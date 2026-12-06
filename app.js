import {
  moods,
  personalizedScores,
  poseStrength,
  fromScores,
  mismatch,
  systemPrompt,
} from "./emotion.mjs";
const $ = (id) => document.getElementById(id);
let state = null,
  history = [],
  logs = [],
  key = "",
  model = "",
  busy = false,
  stream = null,
  landmarker = null,
  frame = 0,
  lastFrame = -1,
  lastDetect = 0,
  lastLog = 0,
  baseline = {},
  examples = {},
  currentBlend = {},
  calibration = null,
  breathTimer = null,
  breathStarted = 0,
  lastContext = { isIncongruent: false, textValence: 0 };
function toast(text) {
  $("toast").textContent = text;
  $("toast").hidden = false;
  clearTimeout(toast.timer);
  toast.timer = setTimeout(() => ($("toast").hidden = true), 4000);
}
function store() {
  try {
    sessionStorage.setItem(
      "today-mood-session",
      JSON.stringify({ logs, state }),
    );
  } catch {
    toast("브라우저 저장 공간을 사용할 수 없어 현재 화면에만 기록합니다.");
  }
}
try {
  const saved = JSON.parse(
    sessionStorage.getItem("today-mood-session") || "null",
  );
  if (saved && Array.isArray(saved.logs)) {
    logs = saved.logs
      .filter(
        (x) =>
          Number.isFinite(x.v) &&
          Number.isFinite(x.a) &&
          Number.isFinite(x.time),
      )
      .slice(-500);
    if (
      saved.state &&
      Number.isFinite(saved.state.v) &&
      Number.isFinite(saved.state.a)
    )
      state = { ...saved.state, source: "이전 선택" };
  }
} catch {}
function showPanel(id) {
  document.querySelectorAll(".panel").forEach((x) => (x.hidden = x.id !== id));
  document.querySelectorAll(".tab").forEach((x) => {
    const on = x.dataset.panel === id;
    x.classList.toggle("active", on);
    x.setAttribute("aria-selected", String(on));
  });
  if (id === "record") drawCharts();
}
document
  .querySelectorAll(".tab")
  .forEach((x) => (x.onclick = () => showPanel(x.dataset.panel)));
$("moods").innerHTML = moods
  .map(
    (m) =>
      `<button class="mood" data-mood="${m.id}" aria-pressed="false"><span class="face">${m.icon}</span>${m.label}</button>`,
  )
  .join("");
function setState(next, record = false, event = "기분 선택") {
  state = next;
  renderState();
  if (record) addLog(event);
}
function renderState() {
  document
    .querySelectorAll("[data-mood]")
    .forEach((x) =>
      x.setAttribute("aria-pressed", String(state?.id === x.dataset.mood)),
    );
  $("source").textContent = state?.source || "직접 선택";
  $("moodSummary").textContent = state
    ? `${state.label} · 긍정도 ${state.v.toFixed(2)} / 각성도 ${state.a.toFixed(2)}`
    : "기분을 선택하거나 표정을 살펴보세요.";
  $("careIntro").textContent = state
    ? `지금의 ${state.label} 기분에 맞춰, 작은 전환을 골라보세요.`
    : "기분에 맞는 방법을 하나 골라보세요.";
  if (state?.scores)
    $("probabilities").innerHTML = state.scores
      .map(
        (n, i) =>
          `<div class="prob-row"><span>${moods[i].label}</span><progress max="1" value="${n}"></progress><span>${(n * 100).toFixed(0)}%</span></div>`,
      )
      .join("");
  drawCharts();
}
document.querySelectorAll("[data-mood]").forEach(
  (x) =>
    (x.onclick = () => {
      stopCamera();
      const m = moods.find((m) => m.id === x.dataset.mood);
      setState({ ...m, source: "직접 선택" }, true, "직접 기분 선택");
      lastContext = { isIncongruent: false, textValence: 0 };
      $("incongruence").hidden = true;
    }),
);
function addLog(event) {
  if (!state) return;
  logs.push({
    time: Date.now(),
    v: state.v,
    a: state.a,
    label: state.label,
    source: state.source,
    event,
  });
  logs = logs.slice(-500);
  store();
  drawCharts();
}
function message(role, text, error = false) {
  const box = document.createElement("div");
  box.className = `message ${role}${error ? " error" : ""}`;
  const label = document.createElement("span");
  label.className = "speaker";
  label.textContent =
    role === "user"
      ? "나"
      : error
        ? "연결 안내"
        : key
          ? "오늘의 기분 · AI"
          : "오늘의 기분 · 기본 안내";
  const p = document.createElement("p");
  p.textContent = text;
  box.append(label, p);
  $("chat").append(box);
  $("chat").scrollTop = $("chat").scrollHeight;
}
function updateContext(text) {
  lastContext = mismatch(state, text);
  $("incongruence").hidden = !lastContext.isIncongruent;
  $("incongruence").textContent =
    `${state?.source === "표정 추정" ? "표정" : "선택한 기분"}과 말의 정서 방향이 다르게 나타났어요. 실제 마음은 직접 들려주신 이야기를 우선해요.`;
}
async function generate(text, task = "대화", includeHistory = true) {
  const prompt = systemPrompt(state, lastContext, task);
  $("prompt").textContent = prompt;
  if (!key) return null;
  const contents = includeHistory
    ? [...history.slice(-12), { role: "user", parts: [{ text }] }]
    : [{ role: "user", parts: [{ text }] }];
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 30000);
  try {
    const response = await fetch(
      `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json", "x-goog-api-key": key },
        body: JSON.stringify({
          systemInstruction: { parts: [{ text: prompt }] },
          contents,
          generationConfig: { temperature: 0.7, maxOutputTokens: 1200 },
        }),
        signal: controller.signal,
      },
    );
    if (!response.ok) {
      const e = new Error(
        response.status === 429
          ? "사용량 한도에 도달했어요. 잠시 후 다시 시도하거나 키의 할당량을 확인해주세요."
          : response.status === 400 || response.status === 403
            ? "키와 모델 접근 권한을 연결 설정에서 확인해주세요."
            : response.status === 404
              ? "모델을 찾을 수 없어요. 연결 설정에서 모델 목록을 다시 불러와 선택해주세요."
              : `연결에 실패했어요 (${response.status}). 잠시 후 다시 시도해주세요.`,
      );
      throw e;
    }
    const data = await response.json();
    const answer = (data.candidates?.[0]?.content?.parts || [])
      .filter((p) => !p.thought)
      .map((p) => p.text || "")
      .join("")
      .trim();
    if (!answer)
      throw new Error(
        "응답이 비어 있거나 차단되었어요. 표현을 바꾸어 다시 시도해주세요.",
      );
    $("aiStatus").textContent = "Gemini 연결됨 · " + model;
    return answer;
  } catch (e) {
    if (e.name === "AbortError")
      throw new Error("응답 대기 시간이 길어졌어요. 다시 시도해주세요.");
    if (e instanceof TypeError)
      throw new Error("네트워크 연결을 확인해주세요.");
    throw e;
  } finally {
    clearTimeout(timer);
  }
}
function localReply() {
  if (lastContext.isIncongruent)
    return "괜찮다는 말과 지금의 기분 사이에 조금 다른 느낌이 있을 수도 있겠네요. 어느 쪽으로도 단정하지 않을게요. 괜찮다면 지금 가장 마음에 남는 일 하나를 들려주세요.\n[기본 안내 · AI 미연결]";
  if (state?.a > 0.35)
    return "지금 잠깐 속도를 늦춰도 괜찮아요. 어깨의 힘을 가볍게 풀고 편안하게 숨을 쉬어보세요. ‘작은 기분 전환’에서 1분 쉬어가기를 해볼 수 있어요.\n[기본 안내 · AI 미연결]";
  if (state?.v < 0)
    return "오늘 마음을 꺼내줘서 고마워요. 당장 기분을 바꾸려 애쓰지 않아도 괜찮아요. 잠시 쉬거나 오늘의 마음 한 줄을 적어보면 어떨까요?\n[기본 안내 · AI 미연결]";
  return "지금의 이야기를 천천히 적어보세요. ‘작은 기분 전환’에서 나에게 맞는 휴식을 고를 수 있어요. 더 자연스러운 AI 대화는 연결 설정에서 Gemini를 연결하면 시작돼요.\n[기본 안내 · AI 미연결]";
}
function lock(on) {
  busy = on;
  $("send").disabled = on;
  document.querySelectorAll("[data-tool]").forEach((b) => (b.disabled = on));
  $("send").textContent = on ? "생각 중…" : "보내기";
}
$("chatForm").onsubmit = async (e) => {
  e.preventDefault();
  const text = $("message").value.trim();
  if (!text || busy) return;
  lock(true);
  updateContext(text);
  message("user", text);
  $("message").value = "";
  addLog("대화 전");
  try {
    const reply = (await generate(text)) || localReply();
    message("assistant", reply);
    history.push(
      { role: "user", parts: [{ text }] },
      { role: "model", parts: [{ text: reply }] },
    );
    history = history.slice(-20);
    addLog("대화 후 · 관측값");
  } catch (e) {
    message("assistant", e.message, true);
  } finally {
    lock(false);
  }
};
document.querySelectorAll("[data-say]").forEach(
  (b) =>
    (b.onclick = () => {
      $("message").value = b.dataset.say;
      $("message").focus();
    }),
);
$("settingsOpen").onclick = () => $("settings").showModal();
let lookupVersion = 0;
function invalidateModels() {
  lookupVersion++;
  $("model").replaceChildren(new Option("먼저 목록을 불러오세요", ""));
  $("settingsStatus").textContent = "";
}
$("plan").onchange = invalidateModels;
$("apiKey").oninput = invalidateModels;
$("loadModels").onclick = async () => {
  invalidateModels();
  const version = lookupVersion;
  const token = $("apiKey").value.trim() || key;
  if (!token) {
    $("settingsStatus").textContent = "먼저 API 키를 입력해주세요.";
    return;
  }
  $("settingsStatus").textContent = "Google에서 모델 목록을 확인하고 있어요…";
  try {
    const names = [];
    let page = "";
    do {
      const url = new URL(
        "https://generativelanguage.googleapis.com/v1beta/models",
      );
      url.searchParams.set("pageSize", "100");
      if (page) url.searchParams.set("pageToken", page);
      const r = await fetch(url, {
        headers: { "x-goog-api-key": token },
        signal: AbortSignal.timeout(15000),
      });
      if (version !== lookupVersion) return;
      if (!r.ok)
        throw new Error(
          r.status === 429
            ? "요청 한도에 도달했어요. 잠시 후 다시 시도해주세요."
            : "모델 조회 실패 (" +
              r.status +
              "). 키와 접근 권한을 확인해주세요.",
        );
      const data = await r.json();
      for (const m of data.models || []) {
        const id = m.name.replace(/^models\//, "");
        if (
          m.supportedGenerationMethods?.includes("generateContent") &&
          /^gemini-/.test(id) &&
          !/image|audio|tts|robotics|computer-use|deep-research|embedding|live/.test(
            id,
          )
        )
          names.push(id);
      }
      page = data.nextPageToken || "";
    } while (page);
    if (version !== lookupVersion) return;
    const free = [
      "gemini-3.1-flash-lite",
      "gemini-2.5-flash-lite",
      "gemini-2.5-flash",
    ];
    const list =
      $("plan").value === "free"
        ? free.filter((id) => names.includes(id))
        : names.sort();
    if (!list.length)
      throw new Error(
        "이 조건에 맞는 모델을 찾지 못했어요. AI Studio에서 프로젝트의 모델과 할당량을 확인해주세요.",
      );
    $("model").replaceChildren(...list.map((id) => new Option(id, id)));
    $("settingsStatus").textContent =
      "모델을 고르고 연결 설정 적용을 눌러주세요.";
  } catch (e) {
    if (version === lookupVersion) $("settingsStatus").textContent = e.message;
  }
};
$("saveSettings").onclick = () => {
  const candidate = $("model").value.trim();
  if (!/^[a-zA-Z0-9._-]+$/.test(candidate)) {
    toast("모델 목록을 불러온 뒤 선택해주세요.");
    return;
  }
  key = $("apiKey").value.trim() || key;
  model = candidate;
  $("apiKey").value = "";
  $("aiStatus").textContent = key
    ? "Gemini 연결 준비 · 전송 시 확인"
    : "기본 안내 모드";
  $("settings").close();
  toast(
    key
      ? "설정을 적용했어요. 대화를 보내면 연결을 확인해요."
      : "키 없이 기본 안내로 이용해요.",
  );
};
$("clearKey").onclick = () => {
  invalidateModels();
  key = "";
  $("apiKey").value = "";
  $("aiStatus").textContent = "기본 안내 모드";
  $("settingsStatus").textContent = "API 키를 지웠어요.";
};
function stopCamera() {
  cancelAnimationFrame(frame);
  stream?.getTracks().forEach((t) => t.stop());
  stream = null;
  $("video").srcObject = null;
  $("cameraToggle").textContent = "표정으로 확인하기";
  $("cameraStatus").textContent = "카메라가 꺼져 있어요";
  $("calibrate").disabled = true;
  calibration = null;
  $("mesh").getContext("2d").clearRect(0, 0, $("mesh").width, $("mesh").height);
  if (state?.source === "표정 추정") {
    state = null;
    $("probabilities").replaceChildren();
    $("blendshapes").textContent = "얼굴 데이터 대기 중";
    renderState();
    store();
  }
}
$("cameraToggle").onclick = async () => {
  if (stream) {
    stopCamera();
    return;
  }
  $("cameraToggle").disabled = true;
  $("vision").open = true;
  $("cameraStatus").textContent = "분석 모델을 준비하고 있어요…";
  try {
    if (!navigator.mediaDevices?.getUserMedia)
      throw new Error(
        "HTTPS 환경의 최신 브라우저에서 카메라를 사용할 수 있어요.",
      );
    $("cameraStatus").textContent = "브라우저에서 카메라 사용을 허용해주세요.";
    stream = await navigator.mediaDevices.getUserMedia({
      video: { width: 640, height: 480, facingMode: "user" },
      audio: false,
    });
    $("cameraStatus").textContent = "표정 분석 모델을 불러오는 중이에요…";
    if (!landmarker) {
      const { FilesetResolver, FaceLandmarker } = await import(
        "https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@0.10.21/vision_bundle.mjs"
      );
      const vision = await FilesetResolver.forVisionTasks(
        "https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@0.10.21/wasm",
      );
      landmarker = await FaceLandmarker.createFromOptions(vision, {
        baseOptions: {
          modelAssetPath:
            "https://storage.googleapis.com/mediapipe-models/face_landmarker/face_landmarker/float16/1/face_landmarker.task",
          delegate: "CPU",
        },
        runningMode: "VIDEO",
        outputFaceBlendshapes: true,
        numFaces: 1,
      });
    }
    $("video").srcObject = stream;
    await $("video").play();
    lastFrame = -1;
    $("cameraToggle").textContent = "카메라 끄기";
    $("calibrate").disabled = false;
    detect();
  } catch (e) {
    stopCamera();
    $("cameraStatus").textContent =
      e.name === "NotAllowedError"
        ? "카메라 권한을 허용해주세요. 직접 기분 선택도 가능해요."
        : e.message || "카메라를 시작할 수 없어요.";
    toast("표정 분석을 시작하지 못했어요. 권한과 네트워크를 확인해주세요.");
  } finally {
    $("cameraToggle").disabled = false;
  }
};
function detect() {
  if (!stream) return;
  try {
    const video = $("video"),
      now = performance.now();
    if (
      video.readyState >= 2 &&
      video.currentTime !== lastFrame &&
      now - lastDetect > 100
    ) {
      lastFrame = video.currentTime;
      lastDetect = now;
      const result = landmarker.detectForVideo(video, now);
      const points = result.faceLandmarks?.[0];
      const canvas = $("mesh");
      canvas.width = video.videoWidth;
      canvas.height = video.videoHeight;
      const ctx = canvas.getContext("2d");
      ctx.clearRect(0, 0, canvas.width, canvas.height);
      if (points && result.faceBlendshapes?.[0]) {
        ctx.fillStyle = "#b8ebbc";
        for (const p of points) {
          ctx.beginPath();
          ctx.arc(p.x * canvas.width, p.y * canvas.height, 1.2, 0, Math.PI * 2);
          ctx.fill();
        }
        currentBlend = Object.fromEntries(
          result.faceBlendshapes[0].categories.map((x) => [
            x.categoryName,
            x.score,
          ]),
        );
        if (calibration) {
          calibration.samples.push(currentBlend);
          $("calibrationStatus").textContent =
            `보정 중 ${calibration.samples.length}/20 · ${calibration.label} 표정을 유지해주세요`;
          if (calibration.samples.length >= 20) {
            const sample = Object.fromEntries(
              Object.keys(currentBlend).map((k) => [
                k,
                calibration.samples.reduce((s, b) => s + b[k], 0) /
                  calibration.samples.length,
              ]),
            );
            if (calibration.id === "neutral") {
              baseline = sample;
              examples = {};
              $("calibrationStatus").textContent =
                "무표정 보정 완료 · 원하는 표정을 지은 뒤 해당 등록 버튼을 누르세요.";
            } else if (poseStrength(sample, baseline) < 0.08) {
              $("calibrationStatus").textContent =
                "무표정과 움직임 차이가 작아요. 표정을 먼저 지은 뒤 다시 등록해주세요.";
            } else {
              examples[calibration.id] = sample;
              $("calibrationStatus").textContent =
                calibration.label +
                " 등록 완료 · 등록한 표정: " +
                moods
                  .filter((m) => examples[m.id])
                  .map((m) => m.label)
                  .join(", ");
            }
            calibration = null;
          }
        }
        let scores = personalizedScores(currentBlend, baseline, examples);
        if (state?.source === "표정 추정" && state.scores)
          scores = scores.map((n, i) => n * 0.25 + state.scores[i] * 0.75);
        setState({ ...fromScores(scores), source: "표정 추정" });
        $("cameraStatus").textContent =
          `${points.length} 랜드마크 · 브라우저 내부 분석`;
        const labels = {
          mouthSmileLeft: "왼쪽 입꼬리 올라감",
          mouthFrownLeft: "왼쪽 입꼬리 내려감",
          jawOpen: "입 벌림",
          eyeWideLeft: "왼쪽 눈 크게 뜸",
          browDownLeft: "왼쪽 눈썹 내려감",
          browInnerUp: "양 눈썹 안쪽 올라감",
        };
        $("blendshapes").textContent = Object.entries(labels)
          .map(
            ([id, label]) => label + " · " + (currentBlend[id] || 0).toFixed(3),
          )
          .join("\n");
        if (now - lastLog > 5000) {
          lastLog = now;
          addLog("표정 관측");
        }
      } else {
        $("cameraStatus").textContent =
          "얼굴이 보이지 않아요. 카메라를 정면으로 바라봐주세요.";
        if (state?.source === "표정 추정") {
          state = null;
          renderState();
        }
        $("probabilities").replaceChildren();
        calibration = null;
        $("calibrationStatus").textContent = "얼굴을 확인한 뒤 보정해주세요.";
      }
    }
    frame = requestAnimationFrame(detect);
  } catch {
    stopCamera();
    toast("표정 분석이 중단됐어요. 카메라를 다시 시작해주세요.");
  }
}
$("calibrate").onclick = () => {
  if (stream) {
    calibration = { id: "neutral", label: "편안한", samples: [] };
  }
};
for (const mood of moods.filter((m) => m.id !== "calm")) {
  const button = document.createElement("button");
  button.className = "quiet";
  button.textContent = mood.label + " 등록";
  button.onclick = () => {
    if (!stream || !Object.keys(baseline).length) {
      toast("카메라를 켜고 무표정 기준을 먼저 보정해주세요.");
      return;
    }
    calibration = { id: mood.id, label: mood.label, samples: [] };
  };
  $("poseControls").append(button);
}
function stopBreath() {
  clearInterval(breathTimer);
  breathTimer = null;
  $("breathing").hidden = true;
  $("orb").classList.remove("expand");
}
function startBreath() {
  stopBreath();
  $("breathing").hidden = false;
  breathStarted = Date.now();
  function tick() {
    const elapsed = (Date.now() - breathStarted) / 1000;
    if (elapsed >= 60) {
      stopBreath();
      $("toolResult").textContent =
        "1분을 나에게 선물했어요. 지금 기분을 다시 확인해보세요.";
      addLog("호흡 완료 · 재확인 대기");
      return;
    }
    const inhale = elapsed % 10 < 4;
    $("breathText").textContent = inhale
      ? "천천히 들이쉬기"
      : "편안하게 내쉬기";
    $("orb").classList.toggle("expand", inhale);
    $("breathTime").textContent = `남은 시간 ${Math.ceil(60 - elapsed)}초`;
  }
  tick();
  breathTimer = setInterval(tick, 200);
}
$("breathStop").onclick = () => {
  stopBreath();
  $("toolResult").textContent = "여기까지 쉬어가도 괜찮아요.";
  addLog("호흡 중지");
};
const toolNames = {
  breath: "1분 호흡",
  music: "음악 추천",
  encourage: "응원 한마디",
  diary: "감정 일기",
};
document.querySelectorAll("[data-tool]").forEach(
  (b) =>
    (b.onclick = async () => {
      if (busy) return;
      const tool = b.dataset.tool;
      stopBreath();
      addLog(`${toolNames[tool]} 시작`);
      if (tool === "breath") {
        $("toolResult").textContent =
          "4초 들이쉬고 6초 내쉬는 편안한 호흡이에요. 호흡은 억지로 맞추지 않아도 괜찮아요.";
        startBreath();
        return;
      }
      lock(true);
      $("toolResult").textContent = "지금 마음에 맞춰 준비하고 있어요…";
      try {
        const instruction =
          tool === "music"
            ? "지금 감정에 어울리는 음악 장르와 검색어를 제안해줘."
            : tool === "encourage"
              ? "지금 나에게 필요한 응원 두 문장을 써줘."
              : `이 대화에서 내가 직접 말한 사실만 사용해 감정 일기 초안을 써줘. 없는 경험을 추가하지 마. 대화: ${
                  history
                    .filter((x) => x.role === "user")
                    .map((x) => x.parts[0].text)
                    .join("\n") ||
                  "아직 대화 없음. 빈칸을 채울 수 있는 일기 양식으로 작성."
                }`;
        const local =
          tool === "music"
            ? state?.a > 0.35
              ? "잔잔한 피아노나 어쿠스틱 음악을 작은 소리로 들어보세요. 검색어: 조용한 피아노 연주"
              : "편안한 로파이 또는 밝은 어쿠스틱 음악을 골라보세요. 검색어: 편안한 어쿠스틱"
            : tool === "encourage"
              ? "오늘을 완벽하게 해내지 않아도 괜찮아요. 잠깐 쉬는 시간도 나를 돌보는 선택이에요."
              : `[직접 작성하는 일기 양식]\n오늘의 기분: ${state?.label || "아직 선택하지 않음"}\n마음에 남은 일: ______\n나에게 해주고 싶은 말: ______`;
        $("toolResult").textContent =
          (await generate(instruction, toolNames[tool], false)) ||
          `${local}\n\n[기본 콘텐츠 · AI 미연결]`;
        if (tool === "music") {
          const a = document.createElement("a");
          a.href = `https://www.youtube.com/results?search_query=${encodeURIComponent(state?.a > 0.35 ? "잔잔한 피아노 연주" : "편안한 어쿠스틱 음악")}`;
          a.textContent = "YouTube에서 음악 찾아보기";
          a.target = "_blank";
          a.rel = "noopener noreferrer";
          $("toolResult").append(document.createElement("br"), a);
        }
        addLog(`${toolNames[tool]} 완료 · 재확인 대기`);
      } catch (e) {
        $("toolResult").textContent = e.message;
      } finally {
        lock(false);
      }
    }),
);
$("afterCare").onclick = () => {
  showPanel("today");
  toast("지금 기분을 다시 선택하거나 카메라로 확인해보세요.");
  $("moods").querySelector("button").focus();
};
function axes(canvas, va = false) {
  const c = canvas.getContext("2d"),
    w = canvas.width,
    h = canvas.height;
  c.clearRect(0, 0, w, h);
  c.font = "14px sans-serif";
  c.strokeStyle = "#e1e8dc";
  c.fillStyle = "#60705f";
  for (let n = -1; n <= 1; n += 0.5) {
    const y = 35 + ((1 - n) / 2) * (h - 80);
    c.beginPath();
    c.moveTo(45, y);
    c.lineTo(w - 20, y);
    c.stroke();
    c.fillText(n.toFixed(1), 7, y + 5);
  }
  if (va) {
    const x = 45 + (w - 65) / 2;
    c.beginPath();
    c.moveTo(x, 20);
    c.lineTo(x, h - 45);
    c.stroke();
    c.fillText("부정", 45, h - 15);
    c.fillText("긍정", w - 55, h - 15);
    c.fillText("각성", x + 8, 20);
    c.fillText("이완", x + 8, h - 48);
  }
  return {
    c,
    w,
    h,
    x: (v) => 45 + ((v + 1) / 2) * (w - 65),
    y: (v) => 35 + ((1 - v) / 2) * (h - 80),
  };
}
function drawCharts() {
  const va = axes($("va"), true);
  if (state) {
    va.c.fillStyle = "#477348";
    va.c.beginPath();
    va.c.arc(va.x(state.v), va.y(state.a), 8, 0, Math.PI * 2);
    va.c.fill();
  }
  const chart = axes($("timeline"));
  const visible = logs.slice(-60);
  for (const [field, color, dash] of [
    ["v", "#477348", []],
    ["a", "#9b7752", [6, 4]],
  ]) {
    chart.c.strokeStyle = color;
    chart.c.lineWidth = 2.5;
    chart.c.setLineDash(dash);
    chart.c.beginPath();
    visible.forEach((p, i) => {
      const x = 45 + (i / Math.max(1, visible.length - 1)) * (chart.w - 65);
      if (i === 0) chart.c.moveTo(x, chart.y(p[field]));
      else chart.c.lineTo(x, chart.y(p[field]));
    });
    chart.c.stroke();
    chart.c.setLineDash([]);
    if (visible.length === 1) {
      chart.c.fillStyle = color;
      chart.c.beginPath();
      chart.c.arc(45, chart.y(visible[0][field]), 4, 0, Math.PI * 2);
      chart.c.fill();
    }
  }
  if (visible.length) {
    chart.c.fillStyle = "#60705f";
    chart.c.fillText(
      new Date(visible[0].time).toLocaleTimeString("ko-KR"),
      45,
      chart.h - 15,
    );
    chart.c.fillText(
      new Date(visible.at(-1).time).toLocaleTimeString("ko-KR"),
      chart.w - 110,
      chart.h - 15,
    );
  }
  const first = logs[0],
    last = logs.at(-1);
  $("comparison").textContent =
    first && last
      ? `시작: ${first.label} · 지금: ${last.label} / 긍정도 변화 ${(last.v - first.v).toFixed(2)}, 각성도 변화 ${(last.a - first.a).toFixed(2)}`
      : "기분을 선택하면 이 세션의 변화가 기록돼요.";
  $("events").replaceChildren();
  logs
    .slice(-20)
    .reverse()
    .forEach((l) => {
      const p = document.createElement("p");
      p.textContent = `${new Date(l.time).toLocaleTimeString("ko-KR")} · ${l.event} · ${l.label} (${l.source})`;
      $("events").append(p);
    });
}
$("export").onclick = () => {
  if (!logs.length) {
    toast("저장할 기분 기록이 아직 없어요.");
    return;
  }
  const quote = (s) => '"' + String(s).replaceAll('"', '""') + '"';
  const rows = [
    ["시간", "긍정도", "각성도", "기분", "입력 방식", "활동"],
    ...logs.map((l) => [
      new Date(l.time).toISOString(),
      l.v,
      l.a,
      l.label,
      l.source,
      l.event,
    ]),
  ];
  const blob = new Blob(
    ["\uFEFF" + rows.map((row) => row.map(quote).join(",")).join("\r\n")],
    { type: "text/csv;charset=utf-8" },
  );
  const url = URL.createObjectURL(blob),
    a = document.createElement("a");
  a.href = url;
  a.download = "today-mood-record.csv";
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
};
$("reset").onclick = () => {
  if (busy) {
    toast("응답이 끝난 뒤 초기화해주세요.");
    return;
  }
  if (!confirm("이번 세션의 대화와 감정 기록을 지울까요?")) return;
  stopCamera();
  stopBreath();
  state = null;
  history = [];
  logs = [];
  lastContext = { isIncongruent: false, textValence: 0 };
  baseline = {};
  examples = {};
  $("incongruence").hidden = true;
  $("chat").replaceChildren();
  message("assistant", "새로운 마음 기록을 시작해요. 지금 기분을 들려주세요.");
  $("prompt").textContent =
    "대화를 보내면 실제 전달한 System Prompt가 표시됩니다.";
  $("toolResult").textContent =
    "큰 변화가 아니어도 좋아요. 작은 것부터 시작해요.";
  store();
  renderState();
  toast("이번 세션을 초기화했어요.");
};
window.addEventListener("pagehide", () => {
  stopCamera();
  stopBreath();
});
document.addEventListener("visibilitychange", () => {
  if (document.hidden && stream) {
    stopCamera();
    toast("화면을 떠나 카메라를 껐어요.");
  }
});
renderState();

const permissionButton = document.createElement("button");
permissionButton.type = "button";
permissionButton.className = "quiet";
permissionButton.textContent = "카메라 켜기";
$("cameraStatus").after(permissionButton);
Object.assign(permissionButton.style, {
  position: "absolute",
  top: "40%",
  left: "50%",
  transform: "translateX(-50%)",
});
permissionButton.onclick = () => $("cameraToggle").click();
function syncCameraButton() {
  permissionButton.hidden = Boolean(stream) || $("cameraToggle").disabled;
}
new MutationObserver(syncCameraButton).observe($("cameraToggle"), {
  attributes: true,
  childList: true,
});
syncCameraButton();
