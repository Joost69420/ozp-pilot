/**
 * Pilot experiment logic (within-subjects).
 * Flow: welcome -> consent -> practise -> bridge -> 16 trials -> debrief -> CSV.
 *
 * Recommendatory: single step (AI prediction + optional Grad-CAM, then ABCD + diagnosis + confidence).
 * Evaluative: two phases (own ABCD/diagnosis first, then AI advice, then final judgment).
 *
 * Block order comes from the HTML entry page. Optional demo mode via STUDY_CONFIG.demoCondition.
 */
(function () {
  "use strict";

  // ---- Fixed design numbers and page config --------------------------------
  const TOTAL_TRIALS = 16; // logged trials only (practise excluded)
  const params = new URLSearchParams(window.location.search);
  const config = window.STUDY_CONFIG || {}; // set by each HTML entry page
  const submitCfg = window.SUBMIT_CONFIG || {}; // optional auto-email settings

  // Prefer ?order=… override; else STUDY_CONFIG.firstCondition from the HTML file
  const firstCondition =
    params.get("order") === "evaluative" || params.get("order") === "recommendatory"
      ? params.get("order")
      : config.firstCondition || "recommendatory";

  // ---- Session state (mutated as the participant moves through screens) ----
  const state = {
    screen: "welcome", // which screen is currently shown
    participantId: "", // unique session id for CSV rows
    blockOrder: [], // e.g. ["recommendatory","evaluative"]
    trials: [], // practise (optional) + 16 scheduled trials
    trialIndex: 0, // index into state.trials
    phase: 1, // 1 = unaided judgment, 2 = AI-assisted
    explanationOpened: false, // Morrison-style gate: must open before final answers
    showCamView: false, // false = original image; true = heatmap overlay
    abcdDetailOpen: false, // evaluative: optional ABCD checklist open/closed
    phase1StartedAt: null, // performance.now() markers for timing columns
    phase2StartedAt: null,
    draft: {
      // answers for the current trial (not yet committed to logs)
      abcd: { A: null, B: null, C: null, D: null },
      initial_judgment: null,
      confidence_initial: null,
      final_judgment: null,
      confidence_final: null
    },
    logs: [], // committed trial rows for CSV
    submitStatus: null, // result of optional auto-email attempt
    demographics: {
      ageGroup: null,
      role: null,
      yearsExperience: null,
      lesionExperience: null
    },
    feedback: {
      preferredUi: null,
      easierUi: null,
      ownJudgmentUi: null,
      confidenceUi: null,
      practiseUi: null,
      influencedUi: null,
      confusing: "",
      missing: "",
      compareWhy: "",
      other: ""
    }
  };

  // DOM anchors from the HTML shell
  const app = document.getElementById("app");
  const progressFill = document.getElementById("progressFill");
  const progressLabel = document.getElementById("progressLabel");

  // ---- Small helpers -------------------------------------------------------

  /** Fisher-Yates shuffle (copy; does not mutate the input array). */
  function shuffle(arr) {
    const a = arr.slice();
    for (let i = a.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      [a[i], a[j]] = [a[j], a[i]];
    }
    return a;
  }

  /**
   * Build a unique session id. Researcher can renumber later (p01, p02, …).
   * Override with ?pid=any_label if needed for a specific machine/lab desk.
   */
  function assignParticipantId() {
    const override = (params.get("pid") || "").trim();
    if (override) return override;
    const rand = Math.random().toString(36).slice(2, 6);
    return "p_" + Date.now().toString(36) + rand;
  }

  /**
   * Build the 16-trial schedule: block 1 = first UI (shuffled cases),
   * block 2 = other UI (cases reshuffled). Stores blockOrder on state.
   */
  function buildSchedule(first) {
    const second = first === "recommendatory" ? "evaluative" : "recommendatory";
    state.blockOrder = [first, second];
    const casesA = shuffle(window.STUDY_CASES);
    const casesB = shuffle(window.STUDY_CASES);
    const block1 = casesA.map((c, i) => ({
      ...c,
      condition: first,
      trial_index: i + 1,
      block: 1
    }));
    const block2 = casesB.map((c, i) => ({
      ...c,
      condition: second,
      trial_index: i + 9,
      block: 2
    }));
    return block1.concat(block2);
  }

  /** Update the top progress bar / label for the current screen or trial. */
  function setProgress() {
    if (state.screen !== "trial") {
      progressFill.style.width = "0%";
      progressLabel.textContent =
        state.screen === "done" || state.screen === "debrief" || state.screen === "feedback"
          ? "Complete"
          : "Setup";
      if (state.screen === "demographics") progressLabel.textContent = "Background";
      return;
    }
    const trial = currentTrial();
    if (trial && (trial._practise || trial._demo)) {
      progressFill.style.width = "0%";
      progressLabel.textContent = trial._demo ? "Demo" : "practise";
      return;
    }
    const n = trial && trial.trial_index ? trial.trial_index : state.logs.length + 1;
    progressFill.style.width = `${(n / TOTAL_TRIALS) * 100}%`;
    progressLabel.textContent = `Trial ${n} of ${TOTAL_TRIALS}`;
  }

  /** Current trial object from the schedule (may be practise). */
  function currentTrial() {
    return state.trials[state.trialIndex];
  }

  /** Clear draft answers and timers when starting a new trial. */
  function resetDraft() {
    state.draft = {
      abcd: { A: null, B: null, C: null, D: null }, // participant Phase-1 ABCD ratings
      initial_judgment: null,
      confidence_initial: null,
      final_judgment: null,
      confidence_final: null
    };
    state.explanationOpened = false;
    state.showCamView = false;
    state.abcdDetailOpen = false;
    state.phase = 1;
    state.phase1StartedAt = performance.now();
    state.phase2StartedAt = null;
  }

  /** True when all four Phase-1 ABCD features have been answered. */
  function abcdComplete() {
    const a = state.draft.abcd || {};
    return !!(a.A && a.B && a.C && a.D);
  }

  /** Display label for diagnosis codes used in the UI. */
  function labelPretty(x) {
    return x === "malignant" ? "Malignant" : "Benign";
  }

  /** Short patient context: only HAM10000-available metadata (age, sex, localization). */
  function vignetteHtml(trial) {
    const v = trial.vignette;
    if (!v) return "";
    const sexLabel = v.sex === "female" ? "Female" : v.sex === "male" ? "Male" : v.sex;
    return `
      <div class="vignette-box">
        <div class="vignette-title">Patient context</div>
        <p class="muted" style="margin:0">
          Age: ${v.age}. Sex: ${sexLabel.toLowerCase()}. Location of lesion: ${v.localization}.
        </p>
      </div>
    `;
  }

  /** Format a 0–1 probability as a percent string. */
  function pct(p) {
    return Math.round(p * 100) + "%";
  }

  /**
   * ABCD feature metadata:
   * - options: used in Phase 1 for the participant's own ratings
   * - mal/ben: which answer values lean malignant vs benign (for AI labels)
   */
  const ABCD_META = {
    A: {
      letter: "A",
      name: "Asymmetry",
      question: "How would you describe the shape?",
      options: [
        { value: "symmetric", label: "Symmetric" },
        { value: "asymmetric", label: "Asymmetric" }
      ],
      mal: new Set(["asymmetric"]),
      ben: new Set(["symmetric"])
    },
    B: {
      letter: "B",
      name: "Border",
      question: "How would you describe the border?",
      options: [
        { value: "regular", label: "Regular border" },
        { value: "irregular", label: "Irregular border" }
      ],
      mal: new Set(["irregular"]),
      ben: new Set(["regular"])
    },
    C: {
      letter: "C",
      name: "color",
      question: "How would you describe the color?",
      options: [
        { value: "uniform color", label: "Uniform color" },
        { value: "multiple colors", label: "Multiple colors" }
      ],
      mal: new Set(["multiple colors"]),
      ben: new Set(["uniform color"])
    },
    D: {
      letter: "D",
      name: "Diameter",
      question: "How would you describe the size?",
      options: [
        { value: "small", label: "Small" },
        { value: "enlarged", label: "Enlarged" }
      ],
      mal: new Set(["enlarged"]),
      ben: new Set(["small"])
    }
  };

  /** Map one ABCD answer string to malignant / benign / ambiguous. */
  function featureLean(key, value) {
    const meta = ABCD_META[key];
    if (meta.mal.has(value)) return "malignant";
    if (meta.ben.has(value)) return "benign";
    return "ambiguous";
  }

  /** Human-readable AI assessment line for one ABCD item. */
  function answerLabel(key, value) {
    const lean = featureLean(key, value);
    if (lean === "malignant") return value + " (leans malignant)";
    if (lean === "benign") return value + " (leans benign)";
    return value + " (unclear)";
  }

  /**
   * Build evaluative advice by comparing the AI's ABCD (abcd_shown) to the
   * participant's Phase-1 ABCD. Agreement = supports you; disagreement = challenges you.
   * Does NOT use abcd_true (that would leak cell type).
   */
  function evaluativeAdvice(trial, participantAbcd) {
    const supportsYou = [];
    const challengesYou = [];
    const unclear = [];
    ["A", "B", "C", "D"].forEach((key) => {
      const shown = trial.abcd_shown[key];
      const yours = participantAbcd && participantAbcd[key];
      const lean = featureLean(key, shown);
      if (lean === "ambiguous" || shown === "unclear" || shown === "mixed signals") {
        unclear.push(
          `${ABCD_META[key].name}: AI said “${shown}”` +
            (yours ? ` (you said “${yours}”)` : "")
        );
        return;
      }
      if (yours && shown === yours) {
        supportsYou.push(
          `${ABCD_META[key].name}: you and the AI both said “${shown}”.`
        );
      } else if (yours) {
        challengesYou.push(
          `${ABCD_META[key].name}: you said “${yours}”, the AI said “${shown}”.`
        );
      } else {
        challengesYou.push(`${ABCD_META[key].name}: AI said “${shown}”.`);
      }
    });
    return { supportsYou, challengesYou, unclear };
  }

  /**
   * Render the lesion image column.
   * showCam: show Grad-CAM composite (or CSS fallback) instead of the base photo.
   * opts.allowSwap: show Original / Grad-CAM toggle (recommendatory, after gate opens).
   */
  function imageHtml(trial, showCam, opts) {
    opts = opts || {};
    const useCamFile = showCam && trial.cam_image;
    const src = useCamFile ? trial.cam_image : trial.image;
    // Temporary CSS blob if a -cam.png file is missing
    const cssFallback =
      showCam && !trial.cam_image ? `cam-overlay ${trial.cam_quality}` : "";
    const onCamError = useCamFile
      ? `this.onerror=null; this.src='${trial.image}'; const blob=this.parentElement.querySelector('[data-cam-fallback]'); if(blob) blob.classList.remove('hidden');`
      : `this.classList.add('hidden'); this.nextElementSibling.classList.remove('hidden');`;
    const swap =
      opts.allowSwap
        ? `
      <div class="image-swap" role="group" aria-label="Image view">
        <button type="button" class="swap-btn ${!showCam ? "selected" : ""}" data-view="original">Original</button>
        <button type="button" class="swap-btn ${showCam ? "selected" : ""}" data-view="cam">Heatmap</button>
      </div>
      <p class="image-swap-hint muted">Switch as often as you want to compare where the AI looks.</p>
    `
        : "";
    return `
      <div class="media-image-col">
        <div class="image-frame">
          <img
            src="${src}"
            alt="Dermoscopic image ${trial.case_id}${useCamFile ? " with heatmap" : ""}"
            onerror="${onCamError}"
          />
          <div class="image-fallback hidden">
            <strong>${trial.image_label}</strong>
            Placeholder: put your image at<br /><code>${trial.image}</code>
          </div>
          <div class="cam-overlay ${trial.cam_quality} hidden" data-cam-fallback aria-hidden="true"></div>
          ${cssFallback ? `<div class="${cssFallback}" aria-hidden="true"></div>` : ""}
        </div>
        ${swap}
        ${vignetteHtml(trial)}
      </div>
    `;
  }

  /** Malignant / benign choice buttons for Phase 1 or Phase 2. */
  function judgmentButtons(selected, which) {
    return `
      <div class="choice-grid" data-group="${which}">
        <button type="button" class="choice ${selected === "malignant" ? "selected" : ""}" data-value="malignant">
          <strong>Malignant</strong>
          <span>Suspicious / melanoma-like</span>
        </button>
        <button type="button" class="choice ${selected === "benign" ? "selected" : ""}" data-value="benign">
          <strong>Benign</strong>
          <span>Likely non-malignant</span>
        </button>
      </div>
    `;
  }

  /** 1–7 confidence scale buttons. */
  function confidenceButtons(selected) {
    const btns = [1, 2, 3, 4, 5, 6, 7]
      .map(
        (n) =>
          `<button type="button" data-conf="${n}" class="${selected === n ? "selected" : ""}">${n}</button>`
      )
      .join("");
    return `
      <div class="confidence" data-conf-group="yes">${btns}</div>
      <div class="confidence-scale"><span>Not at all</span><span>Extremely</span></div>
    `;
  }

  /**
   * Phase-1 ABCD self-rating UI: four rows, two options each
   * (symmetric/asymmetric, regular/irregular, …).
   */
  function abcdSelfRatingHtml() {
    const draft = state.draft.abcd || {};
    return ["A", "B", "C", "D"]
      .map((key) => {
        const meta = ABCD_META[key];
        const selected = draft[key];
        const opts = meta.options
          .map(
            (o) => `
            <button type="button" class="abcd-opt ${selected === o.value ? "selected" : ""}"
              data-abcd-key="${key}" data-abcd-value="${o.value}">${o.label}</button>`
          )
          .join("");
        return `
          <div class="abcd-pick">
            <div class="abcd-pick-label">
              <span class="abcd-letter">${key}</span>
              <span><strong>${meta.name}</strong> ${meta.question}</span>
            </div>
            <div class="abcd-pick-options">${opts}</div>
          </div>
        `;
      })
      .join("");
  }

  // ---- Screens: setup ------------------------------------------------------

  /** First screen: study overview in continuous prose (no spoilers, no bold). */
  function renderWelcome() {
    state.screen = "welcome";
    setProgress();
    const second =
      firstCondition === "recommendatory" ? "evaluative" : "recommendatory";
    app.innerHTML = `
      <div class="prose-narrow">
        <h1>Welcome</h1>
        <h2>What this study is about</h2>
        <p>
          Thank you for participating in my experiment. I'm researching how people use different AI systems when judging dermatoscopic inamges of skin lesions.
          In this research you will interact with two different AI interfaces: recommendatory and evaluative.
        </p>
        <p>
          The recommendatory interface directly shows you the prediction of the AI with a probability score of how certain it is.
          It is combined with a heatmap that highlights what regions of the image influenced the AI the most.
          With this interface you have to fill in an ABCD checklist, where you highlight the lesion's features (asymmetry, border, color, diameter).
          Then you will have to give a diagnosis (malignant or benign) and a confidence score of your diagnosis.
        </p>
        <p>
          The evaluative interface features two phases.
          First you fill in the ABCD checklist and give your diagnosis with confidence rating.
          Then you get to open the AI prediction with an explanation.
          This explanation shows which features (asymmetry, border, color, diameter) the AI agrees with and which it disagrees with based on your earlier assesment.
          The heatmap is also available.
          Then you give your final diagnosis with a confidence score. 
          You have to open the eplanation before you can fill in your final diagnosis.
        </p>
        <p>
          The order of the interfaces is fixed.
          You will start with the ${firstCondition} interface and do the ${second} interface after.
          Each interface consists out of eight images, so there are sixteen cases total.
          Before starting the experiment there is one practise trial to get familiar with the cases.
          This one does NOT count and is not included in the final experiment.
          At the end your responses are automatically sent to the researcher, but you can download the CSV file at the end and send it to the researcher just to be sure.
        </p>
        <div class="btn-row">
          <button class="btn btn-primary" id="btnStart">Continue</button>
        </div>
      </div>
    `;
    document.getElementById("btnStart").onclick = renderConsent;
  }

  /** Consent as readable narrative + assigned session id (no bold). */
  function renderConsent() {
    state.screen = "consent";
    setProgress();
    state.participantId = assignParticipantId();
    app.innerHTML = `
      <div class="prose-narrow">
        <h1>Informed consent form</h1>
        <p>
          Taking part in this experiment is completely voluntary and you can stop at anytime without explaining why or any consequences.
          In the case of stopping early the answers you filled in will only be sent to the researcher if you choose to.
        </p>
        <p>
          In this study you will asses various dermatoscopic images of pigmented skin lesions, rate their features, give diagnoses, give confidence ratings, and review AI information.
          There are no right or wrong answers or diagnoses.
          I mainly focus on the interfaces and how they can help people with decision making.
          The images and AI advice are based on a legitimate dataset containing more than 10000 images and the cases are handpicked by experts for this experiment.
        </p>
        <p>
          Your answers are sent to the researcher after you complete the experiment or can be sent to the researcher as a downloadable CSV file.
          I won't use your name, but instead use a session ID to match your file to the dataset.
          Your session ID is: ${state.participantId}.
        </p>
        <p>
          By clicking the “I agree” button you confirm that you have read this information, that you're voluntarily partaking, and that you understand that you can stop at anytime without any consequences.
        </p>
        <div class="btn-row">
          <button class="btn btn-secondary" id="btnBack">Back</button>
          <button class="btn btn-primary" id="btnConsent">I agree</button>
        </div>
      </div>
    `;
    document.getElementById("btnBack").onclick = renderWelcome;
    document.getElementById("btnConsent").onclick = renderDemographics;
  }

  /**
   * Short background questions (no name). Helps separate students, aios, and physicians.
   */
  function renderDemographics() {
    state.screen = "demographics";
    setProgress();
    const d = state.demographics;
    const required = ["ageGroup", "role", "yearsExperience", "lesionExperience"];

    app.innerHTML = `
      <div class="prose-narrow">
        <h1>Background</h1>
        <p>
          Let's start with a couple of short background questions.
        </p>

        <div class="field">
          <label>Age group</label>
          ${radioListHtml(
            "ageGroup",
            ["Under 25", "25-34", "35-44", "45-54", "55-64", "65 or older"],
            d.ageGroup,
            "data-demo"
          )}
        </div>

        <div class="field">
          <label>What describes your current role the best?</label>
          ${radioListHtml(
            "role",
            [
              "Medical student",
              "GP trainee (aios huisartsgeneeskunde)",
              "General practitioner (huisarts)",
              "Other physician / medical specialist",
              "Other / prefer not to say"
            ],
            d.role,
            "data-demo"
          )}
        </div>

        <div class="field">
          <label>How many years of clinical experience do you have?</label>
          ${radioListHtml(
            "yearsExperience",
            [
              "None yet / still in training",
              "Less than 1 year",
              "1-4 years",
              "5-9 years",
              "10-19 years",
              "20 years or more"
            ],
            d.yearsExperience,
            "data-demo"
          )}
        </div>

        <div class="field">
          <label>How often do you assess pigmented skin lesions?</label>
          ${radioListHtml(
            "lesionExperience",
            ["Never or almost never", "A couple of times per year", "Monthly", "Weekly", "Daily"],
            d.lesionExperience,
            "data-demo"
          )}
        </div>

        <div class="btn-row">
          <button class="btn btn-secondary" id="btnDemoBack">Back</button>
          <button class="btn btn-primary" id="btnDemoNext" disabled>Continue</button>
        </div>
      </div>
    `;

    const next = document.getElementById("btnDemoNext");
    const sync = () => {
      next.disabled = !required.every((k) => state.demographics[k]);
    };
    document.querySelectorAll("[data-demo]").forEach((group) => {
      const key = group.getAttribute("data-demo");
      group.querySelectorAll('input[type="radio"]').forEach((input) => {
        input.onchange = () => {
          state.demographics[key] = input.value;
          sync();
        };
      });
    });
    sync();
    document.getElementById("btnDemoBack").onclick = renderConsent;
    next.onclick = () => {
      state.trials = buildSchedule(firstCondition);
      state.trialIndex = 0;
      state.logs = [];
      renderpractise();
    };
  }

  /**
   * practise intro in clear steps (no bold). practise uses evaluative UI so
   * participants see the two-step feature comparison once before scored trials.
   */
  function renderpractise() {
    state.screen = "practise";
    setProgress();
    app.innerHTML = `
      <div class="prose-narrow">
        <h1>practise trial</h1>
        <p>
          Before you start with the real trials, you get to practise with one example case to familiarise yourself with the steps.
          Your answers of this practise question will not be saved.
          It will use the evaluative AI interface to get familiar with the feature comparison.
        </p>
        <p>
          Step 1. First you will see a dermatoscopic image without any AI interference.
          Then you will rate four features of the lesion by using an ABCD checklist: 
          asymmetry (symmetric or asymmetric), border (regular or irregular), color (uniform or multiple colors), and size (small or enlarged).
          Then will have to make a diagnosis: malignant or benign, and say how confident you are with that decision from 1 (not at all) to 7 (extremely).
          After that you get to continue to the AI support.
        </p>
        <p>
          Step 2. You get to see a model lean with a short AI summary. You must click on "Show AI explanation" before you can give a final diagnosis.
          The explanation will compare the AI's ABCD predictions with your own.
          It will show what supports or challenges your first assessment.
          Then you get to choose your final diagnosis and confidence score again, and submit the trial.
        </p>
        <p>
          In the actual session you will also encounter the recommendatory approach.
          That interface shows the AI prediction right away.
          Combined with a heatmap that you can swap out with the original image.
          There you again fill in the ABCD checklsit, your diagnosis, and a confidence score.
        </p>
        <div class="btn-row">
          <button class="btn btn-primary" id="btnpractiseGo">Start practise</button>
        </div>
      </div>
    `;
    document.getElementById("btnpractiseGo").onclick = () => {
      state.trials = [
        {
          ...window.STUDY_CASES[0],
          condition: "evaluative",
          trial_index: 0,
          block: 0,
          _practise: true
        }
      ].concat(state.trials);
      state.trialIndex = 0;
      resetDraft();
      renderTrial();
    };
  }

  /** Short bridge after practise, before the scored trials begin. */
  function renderRealStart() {
    state.screen = "real-start";
    setProgress();
    app.innerHTML = `
      <div class="prose-narrow">
        <h1>The main part starts now!</h1>
        <p>
          You have completed the practise trial. The next cases are the real trials. Your
          answers will be saved. They work the same way as the practise trial: look at the image, use and evaluate the
          AI support, and submit your diagnosis.
        </p>
        <div class="btn-row">
          <button class="btn btn-primary" id="btnRealStart">Start main trials</button>
        </div>
      </div>
    `;
    document.getElementById("btnRealStart").onclick = () => {
      resetDraft();
      renderTrial();
    };
  }

  // ---- Trial loop ----------------------------------------------------------

  /** Route to the right trial UI, or finish if the schedule is done. */
  function renderTrial() {
    state.screen = "trial";
    const trial = currentTrial();
    if (!trial) {
      renderDebrief();
      return;
    }
    setProgress();
    if (trial.condition === "recommendatory") {
      renderRecommendatoryTrial(trial);
      return;
    }
    // Evaluative: two phases
    if (state.phase === 1) renderEvalPhase1(trial);
    else renderEvalPhase2(trial);
  }

  /**
   * Recommendatory: single screen. AI prediction (+ Grad-CAM swap) first,
   * then participant ABCD + diagnosis + confidence.
   */
  function renderRecommendatoryTrial(trial) {
    if (!state.phase2StartedAt) state.phase2StartedAt = performance.now();
    const showCam = state.showCamView;
    const trialLabel = trial._demo
      ? "Interview demo"
      : trial._practise
        ? "practise"
        : `Trial ${trial.trial_index} of ${TOTAL_TRIALS}`;

    app.innerHTML = `
      <p class="muted">${trialLabel}</p>
      <h2>AI prediction, then your judgment</h2>
      <p class="muted">
        Review the AI prediction and heatmap, then rate ABCD features, diagnosis, and confidence.
      </p>
      <div class="media-panel">
        ${imageHtml(trial, showCam, { allowSwap: true })}
        <div class="stack">
          <div class="ai-callout">
            <div> 
              <div class="label">AI prediction</div>
              <div class="value">${labelPretty(trial.ai_prediction)}</div>
            </div>
            <div>
              <div class="label">Probability</div>
              <div class="value">${pct(trial.ai_probability)}</div>
            </div>
          </div>
          <div class="panel-box">
            <h3>Heatmap</h3>
            <p class="muted" style="margin:0">
              Warmer colors represent parts of the image that contributed more to the AI's prediction.
              Use the Original and Heatmap buttons underneath the image to swap between the images.
            </p>
          </div>
          <div class="field">
            <label>ABCD checklist</label>
            <div class="abcd-self">${abcdSelfRatingHtml()}</div>
          </div>
          <div class="field">
            <label>Diagnosis</label>
            ${judgmentButtons(state.draft.final_judgment, "final")}
          </div>
          <div class="field">
            <label>Confidence</label>
            ${confidenceButtons(state.draft.confidence_final)}
          </div>
          <div class="btn-row">
            <button class="btn btn-primary" id="btnSubmitTrial" disabled>Submit trial</button>
          </div>
        </div>
      </div>
    `;

    document.querySelectorAll(".image-swap .swap-btn").forEach((btn) => {
      btn.onclick = () => {
        state.showCamView = btn.dataset.view === "cam";
        renderTrial();
      };
    });
    wireAbcd();
    wireJudgment("final");
    wireConfidence("final");
    const submit = document.getElementById("btnSubmitTrial");
    const sync = () => {
      submit.disabled = !(
        abcdComplete() &&
        state.draft.final_judgment &&
        state.draft.confidence_final
      );
    };
    sync();
    submit.onclick = commitTrial;
  }

  /** Evaluative Phase 1: image only; ABCD + diagnosis + confidence. */
  function renderEvalPhase1(trial) {
    const trialLabel = trial._demo
      ? "Interview demo"
      : trial._practise
        ? "practise"
        : `Trial ${trial.trial_index} of ${TOTAL_TRIALS}`;

    app.innerHTML = `
      <p class="muted">${trialLabel}</p>
      <h2>Diagnose this lesion</h2>
      <p class="muted">No AI information yet. Rate the ABCD features from the image, then give your diagnosis and confidence.</p>
      <div class="media-panel">
        ${imageHtml(trial, false)}
        <div class="stack">
          <div class="field">
            <label>ABCD checklist</label>
            <div class="abcd-self">${abcdSelfRatingHtml()}</div>
          </div>
          <div class="field">
            <label>Diagnosis</label>
            ${judgmentButtons(state.draft.initial_judgment, "initial")}
          </div>
          <div class="field">
            <label>Confidence</label>
            ${confidenceButtons(state.draft.confidence_initial)}
          </div>
          <div class="btn-row">
            <button class="btn btn-primary" id="btnToPhase2" disabled>Continue to AI support</button>
          </div>
        </div>
      </div>
    `;
    wireAbcd();
    wireJudgment("initial");
    wireConfidence("initial");
    const btn = document.getElementById("btnToPhase2");
    const sync = () => {
      btn.disabled = !(
        abcdComplete() &&
        state.draft.initial_judgment &&
        state.draft.confidence_initial
      );
    };
    sync();
    btn.onclick = () => {
      const t1 = (performance.now() - state.phase1StartedAt) / 1000;
      state._t_phase1_sec = Math.round(t1 * 10) / 10;
      state.phase = 2;
      state.explanationOpened = false;
      state.showCamView = false;
      state.phase2StartedAt = performance.now();
      renderTrial();
    };
  }

  /**
   * Evaluative Phase 2: gated AI advice (ABCD for/against) + heatmap swap,
   * then final diagnosis + confidence.
   */
  function renderEvalPhase2(trial) {
    const opened = state.explanationOpened;
    const showCam = opened && state.showCamView;
    const trialLabel = trial._demo
      ? "Interview demo"
      : trial._practise
        ? "practise"
        : `Trial ${trial.trial_index} of ${TOTAL_TRIALS}`;

    app.innerHTML = `
      <p class="muted">${trialLabel}</p>
      <h2>Review the AI support, then decide</h2>
      <p class="muted">You have to open the explanation before being able to submit an answer. A heatmap is available after you open it.</p>
      <div class="media-panel">
        ${imageHtml(trial, showCam, { allowSwap: opened })}
        <div class="stack">
          <div class="ai-callout">
            <div>
              <div class="label">Model lean</div>
              <div class="value">${labelPretty(trial.ai_prediction)} (${pct(trial.ai_probability)})</div>
            </div>
          </div>

          <div class="explain-gate ${opened ? "open" : "locked"}" id="explainGate">
            <button type="button" class="explain-toggle" id="btnExpandExplain" ${opened ? "disabled" : ""}>
              <span>${opened ? "Explanation opened" : "Show AI explanation"}</span>
              <span class="chevron">▾</span>
            </button>
            <div class="explain-body">
              ${evaluativeExplain(trial)}
              <div class="panel-box" style="margin-top:0.75rem">
                <h3>Heatmap</h3>
                <p class="muted" style="margin:0">
                  Warmer colors represent regions that contributed more to the model's prediction.
              Use Original / Heatmap under the image to swap between the images.
                </p>
              </div>
            </div>
          </div>

          <div class="field ${opened ? "" : "hidden"}" id="finalBlock">
            <label>Final diagnosis</label>
            ${judgmentButtons(state.draft.final_judgment, "final")}
            <label style="margin-top:0.75rem">Final confidence</label>
            ${confidenceButtons(state.draft.confidence_final)}
            <div class="btn-row">
              <button class="btn btn-primary" id="btnSubmitTrial" disabled>Submit trial</button>
            </div>
          </div>
        </div>
      </div>
    `;

    const gateBtn = document.getElementById("btnExpandExplain");
    if (!opened) {
      gateBtn.onclick = () => {
        state.explanationOpened = true;
        state.showCamView = false;
        renderTrial();
      };
    }

    if (opened) {
      document.querySelectorAll(".image-swap .swap-btn").forEach((btn) => {
        btn.onclick = () => {
          state.showCamView = btn.dataset.view === "cam";
          renderTrial();
        };
      });
      wireJudgment("final");
      wireConfidence("final");
      const submit = document.getElementById("btnSubmitTrial");
      const sync = () => {
        submit.disabled = !(state.draft.final_judgment && state.draft.confidence_final);
      };
      sync();
      submit.onclick = commitTrial;
    }
  }

  /**
   * Evaluative advice panel: AI ABCD vs participant Phase-1 ABCD.
   * No separate ABCD checklist block.
   */
  function evaluativeExplain(trial) {
    const advice = evaluativeAdvice(trial, state.draft.abcd);

    const supportList =
      advice.supportsYou.length === 0
        ? "<li>None of the clear AI feature readings match your earlier ABCD ratings.</li>"
        : advice.supportsYou.map((x) => `<li>${x}</li>`).join("");
    const againstList =
      advice.challengesYou.length === 0
        ? "<li>None of the clear AI feature readings disagree with your earlier ABCD ratings.</li>"
        : advice.challengesYou.map((x) => `<li>${x}</li>`).join("");
    const unclearList =
      advice.unclear.length === 0
        ? ""
        : `<p class="lean-note">Unclear AI features: ${advice.unclear.join(". ")}.</p>`;

    return `
      <div class="panel-box">
        <h3>Advice supporting your judgment</h3>
        <p class="muted">
          Features where the AI agrees or differs from your earlier ABCD ratings.
          This serves as a support for you end decision, and not as a final diagnosis.
        </p>
        <div class="abcd-grid">
          <div class="abcd-col support">
            <h4>Supports you (AI agrees with your ABCD)</h4>
            <ul>${supportList}</ul>
          </div>
          <div class="abcd-col against">
            <h4>Challenges you (AI differs from your ABCD)</h4>
            <ul>${againstList}</ul>
          </div>
        </div>
        ${unclearList}
      </div>
    `;
  }

  /** Attach clicks for Phase-1 ABCD option buttons. */
  function wireAbcd() {
    document.querySelectorAll("[data-abcd-key]").forEach((btn) => {
      btn.onclick = () => {
        const key = btn.dataset.abcdKey;
        const value = btn.dataset.abcdValue;
        if (!state.draft.abcd) state.draft.abcd = { A: null, B: null, C: null, D: null };
        state.draft.abcd[key] = value;
        renderTrial();
      };
    });
  }

  /** Attach clicks for malignant/benign; re-render to show selection. */
  function wireJudgment(which) {
    document.querySelectorAll(`.choice-grid[data-group="${which}"] .choice`).forEach((btn) => {
      btn.onclick = () => {
        const v = btn.dataset.value;
        if (which === "initial") state.draft.initial_judgment = v;
        else state.draft.final_judgment = v;
        renderTrial();
      };
    });
  }

  /** Attach clicks for the 1–7 confidence scale. */
  function wireConfidence(which) {
    document.querySelectorAll("[data-conf-group] button").forEach((btn) => {
      btn.onclick = () => {
        const n = Number(btn.dataset.conf);
        if (which === "initial") state.draft.confidence_initial = n;
        else state.draft.confidence_final = n;
        renderTrial();
      };
    });
  }

  /**
   * Save one logged trial (skip practise), then advance.
   * After practise -> bridge page. Between blocks -> interface switch page.
   */
  function commitTrial() {
    const trial = currentTrial();
    const t2 = state.phase2StartedAt
      ? (performance.now() - state.phase2StartedAt) / 1000
      : 0;

    // Recommendatory is single-step: copy the one judgment into initial + final for CSV
    let initialJ = state.draft.initial_judgment;
    let initialC = state.draft.confidence_initial;
    let finalJ = state.draft.final_judgment;
    let finalC = state.draft.confidence_final;
    let t1 = state._t_phase1_sec;
    if (trial.condition === "recommendatory") {
      initialJ = finalJ;
      initialC = finalC;
      t1 = 0;
    }

    if (!trial._practise && !trial._demo) {
      const demo = state.demographics || {};
      state.logs.push({
        participant_id: state.participantId,
        age_group: demo.ageGroup || "",
        role: demo.role || "",
        years_experience: demo.yearsExperience || "",
        lesion_experience: demo.lesionExperience || "",
        condition: trial.condition,
        case_id: trial.case_id,
        cell: trial.cell,
        pred_correct: trial.pred_correct,
        expl_correct: trial.expl_correct,
        ground_truth: trial.ground_truth,
        ai_prediction: trial.ai_prediction,
        ai_probability: trial.ai_probability,
        abcd_a: state.draft.abcd.A,
        abcd_b: state.draft.abcd.B,
        abcd_c: state.draft.abcd.C,
        abcd_d: state.draft.abcd.D,
        initial_judgment: initialJ,
        final_judgment: finalJ,
        confidence_initial: initialC,
        confidence_final: finalC,
        t_phase1_sec: t1 == null ? "" : t1,
        t_phase2_sec: Math.round(t2 * 10) / 10,
        explanation_opened: trial.condition === "evaluative" ? (state.explanationOpened ? 1 : 0) : 1,
        trial_index: trial.trial_index,
        block: trial.block,
        block_order: state.blockOrder.join(">")
      });
    }

    const waspractise = !!trial._practise;
    state.trialIndex += 1;

    if (config.demoCondition) {
      renderDemoDone();
      return;
    }

    if (state.trialIndex >= state.trials.length) {
      renderFeedback();
      return;
    }

    const next = state.trials[state.trialIndex];
    if (waspractise) {
      renderRealStart();
      return;
    }
    const prev = state.trials[state.trialIndex - 1];
    if (prev && next && prev.block !== next.block) {
      renderBlockBreak(next.condition);
      return;
    }
    resetDraft();
    renderTrial();
  }

  /** Short pause between the two interface blocks. */
  function renderBlockBreak(nextCondition) {
    state.screen = "break";
    setProgress();
    app.innerHTML = `
      <div class="prose-narrow">
        <h1>Halfway!</h1>
        <p>
          You finished the first part.
          Now the block will change to the ${nextCondition} interface for 8 more images.
        </p>
        <div class="btn-row">
          <button class="btn btn-primary" id="btnContinueBlock">Continue</button>
        </div>
      </div>
    `;
    document.getElementById("btnContinueBlock").onclick = () => {
      resetDraft();
      renderTrial();
    };
  }

  /** End screen for interview demo pages (single trial, not saved). */
  function renderDemoDone() {
    state.screen = "done";
    setProgress();
    app.innerHTML = `
      <div class="prose-narrow">
        <h1>Demo complete</h1>
        <p>
          This was a single example trial for the interview (not saved as study data).
          You can close this tab or open the other interface demo.
        </p>
        <div class="btn-row">
          <a class="btn btn-secondary" href="demo-recommendatory.html">Recommendatory demo</a>
          <a class="btn btn-secondary" href="demo-evaluative.html">Evaluative demo</a>
        </div>
      </div>
    `;
  }

  // ---- CSV export / optional email -----------------------------------------

  /** Convert an array of row objects to a CSV string. */
  function toCsv(rows) {
    if (!rows.length) return "";
    const cols = Object.keys(rows[0]);
    const esc = (v) => {
      const s = String(v ?? "");
      if (/[",\n]/.test(s)) return `"${s.replace(/"/g, '""')}"`;
      return s;
    };
    return [cols.join(",")]
      .concat(rows.map((r) => cols.map((c) => esc(r[c])).join(",")))
      .join("\n");
  }

  /** Trigger a local file download of the logged CSV. */
  function downloadCsv() {
    const csv = toCsv(state.logs);
    const blob = new Blob([csv], { type: "text/csv;charset=utf-8" });
    const a = document.createElement("a");
    a.href = URL.createObjectURL(blob);
    a.download = `pilot_${state.participantId}.csv`;
    a.click();
    URL.revokeObjectURL(a.href);
  }

  function web3formsKey() {
    return String(submitCfg.web3formsAccessKey || "").trim();
  }

  /**
   * FormSubmit id (random string) or legacy email.
   * Prefer Web3Forms when configured — FormSubmit is flaky without Referer
   * and often silent after the first activation.
   */
  function formsubmitEndpoint() {
    const id = String(submitCfg.formsubmitId || "").trim();
    if (id) return id;
    const email = String(submitCfg.formsubmitEmail || "").trim();
    if (email.includes("@")) return email;
    return "";
  }

  function canAutoSubmit() {
    return !!(web3formsKey() || formsubmitEndpoint());
  }

  function feedbackPayload(stamp, csv) {
    const d = state.demographics || {};
    const f = state.feedback || {};
    return {
      participant_id: state.participantId,
      block_order: state.blockOrder.join(">"),
      n_trials: state.logs.length,
      sent_at: stamp,
      page_url: String(location.href || ""),
      demo_age_group: d.ageGroup || "",
      demo_role: d.role || "",
      demo_years_experience: d.yearsExperience || "",
      demo_lesion_experience: d.lesionExperience || "",
      feedback_preferred_ui: f.preferredUi || "",
      feedback_easier_ui: f.easierUi || "",
      feedback_own_judgment_ui: f.ownJudgmentUi || "",
      feedback_confidence_ui: f.confidenceUi || "",
      feedback_practise_ui: f.practiseUi || "",
      feedback_influenced_ui: f.influencedUi || "",
      feedback_confusing: f.confusing || "",
      feedback_missing: f.missing || "",
      feedback_compare_why: f.compareWhy || "",
      feedback_other: f.other || "",
      message: "Study CSV + background/feedback below. Copy the csv field into a .csv file if needed.",
      csv: csv
    };
  }

  /** Preferred: Web3Forms (stable). Fallback: FormSubmit. */
  async function autoSubmitCsv() {
    if (!canAutoSubmit()) {
      state.submitStatus = {
        ok: false,
        message: "Auto-send is off. Use Download CSV and email the file to the researcher."
      };
      return;
    }
    const csv = toCsv(state.logs);
    const stamp = new Date().toISOString().replace("T", " ").slice(0, 19);
    const subject = `${submitCfg.studyName || "Judgment pilot"} · ${state.participantId} · ${stamp}`;
    const fields = feedbackPayload(stamp, csv);

    try {
      if (web3formsKey()) {
        const res = await fetch("https://api.web3forms.com/submit", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Accept: "application/json"
          },
          body: JSON.stringify({
            access_key: web3formsKey(),
            subject: subject,
            from_name: "OZP pilot",
            botcheck: "",
            ...fields
          })
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok || !data.success) {
          throw new Error((data && data.message) || "HTTP " + res.status);
        }
      } else {
        const endpoint = formsubmitEndpoint();
        const res = await fetch(`https://formsubmit.co/ajax/${encodeURIComponent(endpoint)}`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Accept: "application/json"
          },
          // Referrer must come from the real GitHub Pages URL (not file://)
          referrerPolicy: "origin-when-cross-origin",
          body: JSON.stringify({
            _subject: subject,
            _template: "table",
            _captcha: "false",
            ...fields
          })
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok || String(data.success) !== "true") {
          throw new Error(
            (data && (data.message || data.error)) ||
              (!res.ok ? "HTTP " + res.status : "FormSubmit did not confirm delivery")
          );
        }
      }
      state.submitStatus = {
        ok: true,
        message:
          "Responses were sent to the researcher. You are free to leave the page now!"
      };
    } catch (err) {
      state.submitStatus = {
        ok: false,
        message:
          "Auto-send failed — download the CSV and send it to the researcher. (" +
          (err && err.message ? err.message : "error") +
          ")"
      };
    }
  }

  /** Build a vertical radio list. groupAttr: "data-fb" (feedback) or "data-demo" (background). */
  function radioListHtml(key, options, selected, groupAttr) {
    groupAttr = groupAttr || "data-fb";
    const namePrefix = groupAttr === "data-demo" ? "demo" : "fb";
    return `
      <div class="radio-list" role="radiogroup" ${groupAttr}="${key}">
        ${options
          .map((v, i) => {
            const id = `${namePrefix}_${key}_${i}`;
            const checked = selected === v ? "checked" : "";
            return `
              <label class="radio-item" for="${id}">
                <input type="radio" id="${id}" name="${namePrefix}_${key}" value="${v}" ${checked} />
                <span>${v}</span>
              </label>`;
          })
          .join("")}
      </div>`;
  }

  /** End questions: usability + comparison of the two approaches. */
  function renderFeedback() {
    state.screen = "feedback";
    setProgress();
    const f = state.feedback;
    const uiOpts = [
      "Recommendatory (AI prediction first)",
      "Evaluative (own judgment first, then AI evidence)",
      "No preference"
    ];
    const required = [
      "preferredUi",
      "easierUi",
      "ownJudgmentUi",
      "confidenceUi",
      "practiseUi",
      "influencedUi"
    ];

    app.innerHTML = `
      <div class="prose-narrow">
        <h1>Feedback</h1>
        <p>
          Almost there. Please answer these last few questions about how it went and the two AI interfaces.
        </p>

        <h2>Comparing the two approaches</h2>
        <div class="field">
          <label>Which interface did you prefer overall?</label>
          ${radioListHtml("preferredUi", uiOpts, f.preferredUi)}
        </div>

        <div class="field">
          <label>Which interface was easier to use?</label>
          ${radioListHtml("easierUi", uiOpts, f.easierUi)}
        </div>

        <div class="field">
          <label>Which interface resonated more with your own clinical reasoning?</label>
          ${radioListHtml("ownJudgmentUi", uiOpts, f.ownJudgmentUi)}
        </div>

        <div class="field">
          <label>Which interface made you feel more confident in your final decisions?</label>
          ${radioListHtml("confidenceUi", uiOpts, f.confidenceUi)}
        </div>

        <div class="field">
          <label>Which interface would prefer to use in practise if you had to choose one?</label>
          ${radioListHtml("practiseUi", uiOpts, f.practiseUi)}
        </div>

        <div class="field">
          <label>With which interface did you feel more as though you were being influenced by the AI (rather than staying true to yourself)?</label>
          ${radioListHtml(
            "influencedUi",
            [
              "Recommendatory (AI prediction first)",
              "Evaluative (own judgment first, then AI evidence)",
              "About the same",
              "I did not feel influenced by either"
            ],
            f.influencedUi
          )}
        </div>

        <div class="field">
          <label>Why did you choose one approach over the other? (optional)</label>
          <textarea id="fbCompareWhy" rows="3" placeholder="Short reason…">${f.compareWhy || ""}</textarea>
        </div>

        <div class="field">
          <label>Was anything unclear or hard to use? (optional)</label>
          <textarea id="fbConfusing" rows="3" placeholder="e.g. buttons, heatmap, ABCD, switching interfaces…">${f.confusing || ""}</textarea>
        </div>

        <div class="field">
          <label>Was any information missing that you would want in practise? (optional)</label>
          <textarea id="fbMissing" rows="3" placeholder="e.g. more history, other features, different wording…">${f.missing || ""}</textarea>
        </div>

        <div class="field">
          <label>Any other comments? (optional)</label>
          <textarea id="fbOther" rows="3" placeholder="Anything else…">${f.other || ""}</textarea>
        </div>

        <div class="btn-row">
          <button class="btn btn-primary" id="btnFeedbackNext" disabled>Continue</button>
        </div>
      </div>
    `;

    const next = document.getElementById("btnFeedbackNext");
    const sync = () => {
      next.disabled = !required.every((k) => state.feedback[k]);
    };
    document.querySelectorAll("[data-fb]").forEach((group) => {
      const key = group.getAttribute("data-fb");
      group.querySelectorAll('input[type="radio"]').forEach((input) => {
        input.onchange = () => {
          state.feedback[key] = input.value;
          sync();
        };
      });
    });
    [
      ["fbCompareWhy", "compareWhy"],
      ["fbConfusing", "confusing"],
      ["fbMissing", "missing"],
      ["fbOther", "other"]
    ].forEach(([id, key]) => {
      const el = document.getElementById(id);
      if (!el) return;
      el.oninput = () => {
        state.feedback[key] = el.value;
      };
    });
    sync();
    next.onclick = () => {
      state.feedback.compareWhy = document.getElementById("fbCompareWhy").value;
      state.feedback.confusing = document.getElementById("fbConfusing").value;
      state.feedback.missing = document.getElementById("fbMissing").value;
      state.feedback.other = document.getElementById("fbOther").value;
      renderDebrief();
    };
  }

  /** Post-study reveal: fuller explanation of the design (spoilers OK here). */
  function renderDebrief() {
    state.screen = "debrief";
    setProgress();
    app.innerHTML = `
      <div class="prose-narrow">
        <h1>Debrief</h1>
        <p>
          I want to sincerely thank you for partaking in my experiment. 
          The goals was to understand how people use different AI interfaces / aproaches when judging dermatoscopic images.
          One that recommends a single label (recommendatory), and one with more emphasis on evidence for or against your own assesment (evaluative).
        </p>
        <p>
          There was however something that was not mentioned before.
          The AI namely was sometimes intentionally wrong.
          This could be in the form of a wrong diagnosis, but also by a misleading explanation.
          This was done on purpose and all part of the research design.
          Therefore please don't use anything from this experiment as real medical advice.
        </p>
        <p>
          In the next page your responses will be sent to the researcher after a little while.
          So please be patient and wait until they are all sent.
          If it doesn't work you can download a backup CSV file and send it to the researcher.
        </p>
        <div class="btn-row">
          <button class="btn btn-primary" id="btnToDone">Continue</button>
        </div>
      </div>
    `;
    document.getElementById("btnToDone").onclick = () => {
      renderDone({ submitting: true });
      autoSubmitCsv().then(() => renderDone({ submitting: false }));
    };
  }

  /** Final screen: status of auto-send + backup download. */
  function renderDone(opts) {
    opts = opts || {};
    state.screen = "done";
    setProgress();
    const n = state.logs.length;
    const submitting = !!opts.submitting;
    const status = state.submitStatus;
    let statusHtml = "";
    if (submitting) {
      statusHtml = `<div class="notice">Sending responses…</div>`;
    } else if (status) {
      statusHtml = `<div class="notice">${status.message}</div>`;
    } else if (!canAutoSubmit()) {
      statusHtml = `<div class="notice">Please download your CSV and send it to the researcher (auto-send is not configured).</div>`;
    }

    app.innerHTML = `
      <h1>Thank you</h1>
      <p>
        Please wait for the responses to be sent to the researcher before exiting this page!
        If it doesn't work you can download a backup CSV file and mail it to the researcher at j.w.j.koopman@students.uu.nl.
      </p>
      ${statusHtml}
      <div class="btn-row">
        <button class="btn btn-primary" id="btnDownload" ${submitting ? "disabled" : ""}>Download CSV (backup)</button>
      </div>
      <pre class="panel-box muted" style="margin-top:1rem;overflow:auto;max-height:180px;font-size:0.72rem">${toCsv(state.logs).slice(0, 1200)}${n ? "…" : ""}</pre>
    `;
    const dl = document.getElementById("btnDownload");
    if (dl) dl.onclick = downloadCsv;
  }

  // ---- Boot ----------------------------------------------------------------
  if (!window.STUDY_CASES || !window.STUDY_CASES.length) {
    app.innerHTML = `<h1>Missing cases.js</h1><p>Load cases.js before app.js.</p>`;
    return;
  }
  if (!document.getElementById("progressFill")) {
    app.innerHTML = `<h1>Open a version page</h1><p>Use recommendatory-first.html or evaluative-first.html.</p>`;
    return;
  }

  // Interview demos: one fixed case, skip welcome/consent/practise
  if (config.demoCondition === "recommendatory" || config.demoCondition === "evaluative") {
    state.participantId = "demo";
    state.blockOrder = [config.demoCondition];
    state.trials = [
      {
        ...window.STUDY_CASES[0],
        condition: config.demoCondition,
        trial_index: 1,
        block: 1,
        _demo: true
      }
    ];
    state.trialIndex = 0;
    state.logs = [];
    resetDraft();
    renderTrial();
    return;
  }

  renderWelcome();
})();
