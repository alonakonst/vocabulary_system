// Frontend logic for auth, dictionary entries, translations, practice flows, and progress UI.
const SAVED_CREDENTIALS_KEY = "auth.savedCredentials.v1";

const authState = {
    authenticated: false,
    username: null,
};

const practiseState = {
    entries: [],
    aiQuestion: null,
    aiAllowSelection: true,
    aiLoading: false,
    clozeQuestion: null,
    clozeLoading: false,
    mode: "flash_en", // flash_en, flash_da, cloze
    modeSelected: false,
    awaitingNext: false,
    entryStats: {},
    activeEntryId: null,
    activeEntryMarkedIncorrect: false,
    currentExerciseAttempts: 0,
    currentExerciseFinalized: false,
};

const progressState = {
    totalCompleted: 0,
    byCollection: [],
    loading: false,
};

const goalsState = {
    state: null,       // "review" | "setup" | "active"
    weekStart: null,
    weekEnd: null,
    goals: [],          // review/active rows: {id, goal_type, target, label, progress}
    catalog: [],         // setup rows: {goal_type, label, recommended_target, preselected}
    setupSelections: {}, // goal_type -> { included: bool, target: number }
    loaded: false,
};

const GOAL_LABEL_FORMATTERS = {
    add_words: (n) => `Add ${n} new word${n === 1 ? "" : "s"}`,
    master_words: (n) => `Master ${n} word${n === 1 ? "" : "s"}`,
    complete_collections: (n) => `Complete ${n} collection${n === 1 ? "" : "s"}`,
    practice_words: (n) => `Practice ${n} word${n === 1 ? "" : "s"}`,
    practice_collections: (n) => `Practice ${n} word collection${n === 1 ? "" : "s"}`,
    complete_sessions: (n) => `Complete ${n} practice session${n === 1 ? "" : "s"}`,
};

const achievementsState = {
    weeks: [],
    summary: null,
    loaded: false,
    timeline: [],
};

const addWordState = {
    english: "",
    danish: "",
    isExternalInput: true,
};

const collectionState = {
    collections: [],
    loaded: false,
};

const collectionPickerState = {
    pendingSaveData: null,
    selectedId: null,
};

const collectionPractiseState = {
    activeCollection: null,
    queue: [],
    index: 0,
    answered: false,
    correctCount: 0,
    hintLevel: 0,
    incorrectItems: [],
    isRetryRound: false,
    sessionWordCount: 0,
    sessionKey: null,
    renderToken: 0,
    advancing: false,
};

const translationState = {
    suggestion: "",
    targetFieldId: "englishInput",
    inlineApplied: false,
    direction: "da-en",
};

const captureExampleState = {
    examples: [],
};

const entryModalState = {
    entryId: null,
    entryText: "",
    example: null,
    examples: [],
};

function toDisplayText(value) {
    return (value ?? "").toString().trim();
}

function generateSessionKey() {
    if (window.crypto && typeof window.crypto.randomUUID === "function") {
        return window.crypto.randomUUID();
    }
    return `session-${Date.now()}-${Math.random().toString(36).slice(2)}`;
}

function resetCurrentExerciseTracking() {
    practiseState.currentExerciseAttempts = 0;
    practiseState.currentExerciseFinalized = false;
}

function findEntryById(entryId) {
    if (!entryId) {
        return null;
    }
    return practiseState.entries.find((entry) => Number(entry.id) === Number(entryId)) || null;
}

function isNewWordEntry(entryId) {
    const entry = findEntryById(entryId);
    if (!entry) {
        return false;
    }
    return Boolean(entry.is_external_input) && Number(entry.exercise_count || 0) === 0;
}

function renderNewWordNotice(entryId) {
    const notice = document.getElementById("practiseNewWordNotice");
    if (!notice) {
        return;
    }
    const show = isNewWordEntry(entryId);
    notice.classList.toggle("is-hidden", !show);
}

function incrementEntryExerciseCount(entryId) {
    const entry = findEntryById(entryId);
    if (!entry) {
        return;
    }
    entry.exercise_count = Number(entry.exercise_count || 0) + 1;
}

function setEntryProbabilityScore(entryId, value) {
    const entry = findEntryById(entryId);
    const parsed = Number(value);
    if (!entry || !Number.isFinite(parsed)) {
        return;
    }
    entry.probability_score = parsed;
}

async function markEntrySeenForProbability(entryId) {
    if (!authState.authenticated || !entryId) {
        return;
    }
    try {
        const response = await fetch("/practise/entry-seen", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ entry_id: entryId }),
        });
        if (response.status === 401) {
            updateAuthState(false, null);
            return;
        }
        const data = await response.json();
        if (!response.ok) {
            return;
        }
        setEntryProbabilityScore(entryId, data.probability_score);
    } catch (error) {
        console.error("Error marking entry as seen:", error);
    }
}

function registerExerciseIncorrectAttempt() {
    if (practiseState.currentExerciseFinalized) {
        return;
    }
    practiseState.currentExerciseAttempts += 1;
}

async function finalizeExerciseCompletion(kind, wasCorrect, entryId = null) {
    if (practiseState.currentExerciseFinalized) {
        return;
    }
    practiseState.currentExerciseFinalized = true;

    let attemptScore = 4;
    if (wasCorrect) {
        const attemptsUsed = practiseState.currentExerciseAttempts + 1;
        if (attemptsUsed <= 1) {
            attemptScore = 1;
        } else if (attemptsUsed === 2) {
            attemptScore = 2;
        } else {
            attemptScore = 3;
        }
    }

    const logged = await logExerciseCompletion(kind, attemptScore, entryId);
    if (logged && entryId) {
        incrementEntryExerciseCount(entryId);
        if (Number.isFinite(logged.probabilityScore)) {
            setEntryProbabilityScore(entryId, logged.probabilityScore);
        }
        renderNewWordNotice(entryId);
    }
}

function registerServiceWorker() {
    if (!("serviceWorker" in navigator)) {
        return;
    }

    window.addEventListener("load", () => {
        navigator.serviceWorker.register("/sw.js").catch((error) => {
            console.warn("Service worker registration failed:", error);
        });
    });
}

function formatDanishText(value, fallback = "") {
    const text = toDisplayText(value);
    if (text) {
        return `🇩🇰 ${text}`;
    }
    return fallback ? `🇩🇰 ${fallback}` : "";
}

function escapeRegExp(value) {
    return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function escapeHtml(value) {
    const str = (value ?? "").toString();
    return str
        .replace(/&/g, "&amp;")
        .replace(/</g, "&lt;")
        .replace(/>/g, "&gt;")
        .replace(/"/g, "&quot;")
        .replace(/'/g, "&#39;");
}

function highlightTarget(text, target) {
    const safeText = escapeHtml(text || "");
    const safeTarget = escapeHtml(target || "");
    if (!safeText || !safeTarget) {
        return safeText;
    }
    const regex = new RegExp(`(${escapeRegExp(safeTarget)})`, "i");
    return safeText.replace(regex, "<strong>$1</strong>");
}

function normalizeEntryForDisplay(entry) {
    if (!entry) {
        return null;
    }

    const normalizedExample = entry.example
        ? {
              danish: toDisplayText(entry.example.danish),
              english: toDisplayText(entry.example.english),
          }
        : null;

    const normalizedExamples = Array.isArray(entry.examples)
        ? entry.examples
              .map((ex) => ({
                  danish: toDisplayText(ex.danish),
                  english: toDisplayText(ex.english),
              }))
              .filter((ex) => ex.danish || ex.english)
        : [];

    return {
        ...entry,
        text: toDisplayText(entry.text),
        translation: toDisplayText(entry.translation),
        notes: toDisplayText(entry.notes),
        example: normalizedExample,
        examples: normalizedExamples,
        is_external_input: Boolean(entry.is_external_input ?? true),
        probability_score: Number(entry.probability_score ?? 0.8),
        collection_id: entry.collection_id ?? null,
    };
}

function normalizeEntries(entries = []) {
    return entries
        .map((entry) => normalizeEntryForDisplay(entry))
        .filter((entry) => entry !== null);
}

function getEntryStats(entryId) {
    if (!entryId) {
        return { attempts: 0, correct: 0, incorrect: 0, lastPractised: 0, lastResult: null };
    }
    const key = String(entryId);
    if (!practiseState.entryStats[key]) {
        practiseState.entryStats[key] = {
            attempts: 0,
            correct: 0,
            incorrect: 0,
            lastPractised: 0,
            lastResult: null,
        };
    }
    return practiseState.entryStats[key];
}

function setActiveEntry(entryId) {
    practiseState.activeEntryId = entryId || null;
    practiseState.activeEntryMarkedIncorrect = false;
}

function markEntryResult(entryId, isCorrect) {
    if (!entryId) {
        return;
    }
    const stats = getEntryStats(entryId);
    stats.attempts += 1;
    stats.lastResult = isCorrect;
    stats.lastPractised = Date.now();
    if (isCorrect) {
        stats.correct += 1;
    } else {
        stats.incorrect += 1;
    }
    practiseState.entryStats[String(entryId)] = stats;
}

function markEntryIncorrectOnce(entryId) {
    if (!entryId || practiseState.activeEntryMarkedIncorrect) {
        return;
    }
    markEntryResult(entryId, false);
    practiseState.activeEntryMarkedIncorrect = true;
}

function selectPractiseTarget() {
    if (!practiseState.entries || practiseState.entries.length === 0) {
        return null;
    }

    const candidates = practiseState.entries.filter((entry) => entry && entry.id);
    if (candidates.length === 0) {
        return null;
    }

    const minWeight = 0.01;
    const weights = candidates.map((entry) => {
        const parsed = Number(entry.probability_score);
        const baseWeight = Number.isFinite(parsed) && parsed > 0 ? parsed : 0.8;
        return Math.max(minWeight, baseWeight);
    });
    const total = weights.reduce((sum, value) => sum + value, 0);
    if (!Number.isFinite(total) || total <= 0) {
        return candidates[Math.floor(Math.random() * candidates.length)] || null;
    }

    let draw = Math.random() * total;
    let selected = candidates[0];
    for (let i = 0; i < candidates.length; i += 1) {
        draw -= weights[i];
        if (draw <= 0) {
            selected = candidates[i];
            break;
        }
    }

    if (candidates.length > 1 && Number(selected.id) === Number(practiseState.activeEntryId)) {
        const withoutActive = candidates.filter(
            (entry) => Number(entry.id) !== Number(practiseState.activeEntryId)
        );
        if (withoutActive.length > 0) {
            selected = withoutActive[Math.floor(Math.random() * withoutActive.length)];
        }
    }

    return selected;
}

function detectDirectionFromText(text, fallback = "en-da") {
    const value = toDisplayText(text).toLowerCase();
    if (!value) {
        return fallback;
    }
    // Basic heuristic: Danish characters tip toward da-en, otherwise default to en-da.
    const hasDanishChars = /[æøå]/i.test(value);
    return hasDanishChars ? "da-en" : "en-da";
}


const COMMON_DA_WORDS = new Set(
    [
        "jeg",
        "du",
        "han",
        "hun",
        "vi",
        "i",
        "de",
        "det",
        "den",
        "der",
        "en",
        "et",
        "og",
        "eller",
        "men",
        "ikke",
        "med",
        "til",
        "for",
        "som",
        "på",
        "af",
        "er",
        "var",
        "bliver",
        "blive",
        "have",
        "har",
        "min",
        "mit",
        "mine",
        "din",
        "dit",
        "dine",
        "sin",
        "sit",
        "sine",
        "vores",
        "jeres",
        "deres",
        "end",
        "at",
        "kan",
        "skal",
        "vil",
        "må",
        "så",
    ].map((w) => w.toLowerCase())
);

function extractNotablePhrases(sentence, targetPhrase = "") {
    const normalizedTarget = toDisplayText(targetPhrase || "").toLowerCase();
    const targetParts = new Set(
        normalizedTarget.match(/[A-Za-zÆØÅæøå]+/g)?.map((p) => p.toLowerCase()) || []
    );

    const matches = Array.from(sentence.matchAll(/[A-Za-zÆØÅæøå]+/g)).map((match) => ({
        word: match[0],
        start: match.index,
        end: match.index + match[0].length,
    }));
    if (matches.length === 0) {
        return [];
    }

    const tokens = matches.map((m) => {
        const lower = toDisplayText(m.word).toLowerCase();
        return {
            ...m,
            lower,
            isTarget: lower === normalizedTarget || targetParts.has(lower),
            isCommon: COMMON_DA_WORDS.has(lower),
            used: false,
        };
    });

    const phrases = [];
    tokens.forEach((token, index) => {
        if (token.used || token.isTarget || token.isCommon) {
            return;
        }
        let startIndex = index;
        while (startIndex > 0) {
            const prev = tokens[startIndex - 1];
            const between = sentence.slice(prev.end, tokens[startIndex].start);
            if (prev.used || !prev.isCommon || /\S/.test(between.replace(/\s+/g, ""))) {
                break;
            }
            startIndex -= 1;
        }
        const phraseStart = tokens[startIndex].start;
        const phraseEnd = token.end;
        const phrase = sentence.slice(phraseStart, phraseEnd).trim();
        if (phrase) {
            for (let i = startIndex; i <= index; i += 1) {
                tokens[i].used = true;
            }
            phrases.push(phrase);
        }
    });

    return phrases;
}

function isFlashMode(mode) {
    return mode === "flash_en" || mode === "flash_da";
}

function shuffle(array) {
    for (let i = array.length - 1; i > 0; i -= 1) {
        const j = Math.floor(Math.random() * (i + 1));
        [array[i], array[j]] = [array[j], array[i]];
    }
    return array;
}

function resetPractiseState(message = "Sign in to start practising.") {
    practiseState.entries = [];
    practiseState.aiQuestion = null;
    practiseState.aiAllowSelection = true;
    practiseState.aiLoading = false;
    practiseState.clozeQuestion = null;
    practiseState.clozeLoading = false;
    practiseState.mode = "flash_en";
    practiseState.modeSelected = false;
    practiseState.activeEntryId = null;
    practiseState.activeEntryMarkedIncorrect = false;
    resetCurrentExerciseTracking();

    const aiEmptyMessage = document.getElementById("practiseAiEmptyMessage");
    const aiBody = document.getElementById("practiseAiBody");
    const aiPrompt = document.getElementById("practiseAiPrompt");
    const aiOptions = document.getElementById("practiseAiOptions");
    const aiFeedback = document.getElementById("practiseAiFeedback");

    if (aiEmptyMessage) {
        aiEmptyMessage.textContent = message;
        aiEmptyMessage.classList.remove("is-hidden");
    }
    aiBody?.classList.add("practise__body--hidden");
    if (aiPrompt) {
        aiPrompt.textContent = "…";
    }
    if (aiOptions) {
        aiOptions.innerHTML = "";
    }
    if (aiFeedback) {
        aiFeedback.textContent = "";
    }
    renderNewWordNotice(null);
    renderPractisePages();
}

function renderPractisePages() {
    const modePage = document.getElementById("practiseModePage");
    const contentPage = document.getElementById("practiseContentPage");
    const modeLabel = document.getElementById("practiseModeLabel");

    if (modePage) {
        modePage.classList.toggle("is-hidden", practiseState.modeSelected);
    }
    if (contentPage) {
        contentPage.classList.toggle("is-hidden", !practiseState.modeSelected);
    }
    if (modeLabel) {
        modeLabel.textContent = practiseState.modeSelected ? getModeLabel(practiseState.mode) : "";
    }
    const modeButtons = document.querySelectorAll(".practise__mode-card");
    modeButtons.forEach((btn) => {
        const active = practiseState.modeSelected && btn.dataset.mode === practiseState.mode;
        btn.classList.toggle("practise__mode-card--active", active);
    });
}

function setPractiseEntries(rawEntries) {
    const usableEntries = normalizeEntries(rawEntries).filter(
        (entry) => entry && entry.text && entry.translation
    );

    practiseState.entries = usableEntries;
    usableEntries.forEach((entry) => getEntryStats(entry.id));

    if (practiseState.mode === "cloze" && practiseState.clozeQuestion) {
        // Keep current sentence and suggestions visible after saving new words.
        return;
    }

    updateAiPractiseAvailability();
    prepareClozeQuestion();
}

function updateAiPractiseAvailability() {
    const aiEmptyMessage = document.getElementById("practiseAiEmptyMessage");
    const aiBody = document.getElementById("practiseAiBody");
    renderExerciseVisibility();

    if (!aiEmptyMessage || !aiBody) {
        return;
    }

    if (!practiseState.modeSelected) {
        aiEmptyMessage.textContent = "Pick an exercise type to start.";
        aiEmptyMessage.classList.remove("is-hidden");
        aiBody.classList.add("practise__body--hidden");
        practiseState.aiQuestion = null;
        practiseState.clozeQuestion = null;
        practiseState.aiAllowSelection = true;
        renderNewWordNotice(null);
        return;
    }

    if (practiseState.entries.length === 0) {
        aiEmptyMessage.textContent = "Save at least one entry to unlock AI practise.";
        aiEmptyMessage.classList.remove("is-hidden");
        aiBody.classList.add("practise__body--hidden");
        practiseState.aiQuestion = null;
        practiseState.aiAllowSelection = true;
        renderNewWordNotice(null);
        return;
    }

    aiEmptyMessage.classList.add("is-hidden");
    aiBody.classList.remove("practise__body--hidden");

    if (isFlashMode(practiseState.mode)) {
        if (!practiseState.aiQuestion && !practiseState.aiLoading) {
            prepareAiPractiseQuestion();
        }
    } else if (practiseState.mode === "cloze") {
        if (!practiseState.clozeQuestion && !practiseState.clozeLoading) {
            prepareClozeQuestion();
        } else {
            renderClozeQuestion();
        }
    }
}

function renderClozeQuestion() {
    const promptEl = document.getElementById("practiseClozePrompt");
    const hintEl = document.getElementById("practiseClozeHint");
    const showHintButton = document.getElementById("practiseClozeShowHint");
    const inputEl = document.getElementById("practiseClozeInput");
    const feedbackEl = document.getElementById("practiseClozeFeedback");
    const checkButton = document.getElementById("practiseClozeCheck");
    const giveUpButton = document.getElementById("practiseClozeGiveUp");
    hideClozeWordBar();

    if (
        !promptEl ||
        !hintEl ||
        !showHintButton ||
        !inputEl ||
        !feedbackEl ||
        !checkButton ||
        !giveUpButton
    ) {
        return;
    }

    renderExerciseVisibility();

    const question = practiseState.clozeQuestion;
    if (!question) {
        renderNewWordNotice(null);
        promptEl.textContent = "No sentence available. Add more words.";
        hintEl.textContent = "";
        feedbackEl.textContent = "";
        inputEl.value = "";
        checkButton.setAttribute("disabled", "true");
        showHintButton.setAttribute("disabled", "true");
        giveUpButton.setAttribute("disabled", "true");
        return;
    }

    renderNewWordNotice(question.entryId);
    promptEl.textContent = question.prompt || "Fill in the blank.";
    hintEl.textContent = question.hintEnglish ? `Hint: ${question.hintEnglish}` : "";
    hintEl.classList.add("practise__hint--hidden");
    showHintButton.textContent = "Show hint";
    showHintButton.removeAttribute("disabled");
    giveUpButton.removeAttribute("disabled");
    feedbackEl.textContent = "";
    inputEl.value = "";
    inputEl.removeAttribute("disabled");
    checkButton.removeAttribute("disabled");
    practiseState.awaitingNext = false;
    inputEl.focus();
}

function levenshteinDistance(a, b) {
    const matrix = Array.from({ length: a.length + 1 }, () => new Array(b.length + 1).fill(0));
    for (let i = 0; i <= a.length; i += 1) {
        matrix[i][0] = i;
    }
    for (let j = 0; j <= b.length; j += 1) {
        matrix[0][j] = j;
    }
    for (let i = 1; i <= a.length; i += 1) {
        for (let j = 1; j <= b.length; j += 1) {
            const cost = a[i - 1] === b[j - 1] ? 0 : 1;
            matrix[i][j] = Math.min(
                matrix[i - 1][j] + 1,
                matrix[i][j - 1] + 1,
                matrix[i - 1][j - 1] + cost
            );
        }
    }
    return matrix[a.length][b.length];
}

function renderNextExerciseButton() {
    let control = document.getElementById("practiseNextExercise");
    const container = document.getElementById("practiseAiBody");
    if (!container) {
        return;
    }
    if (!control) {
        control = document.createElement("button");
        control.id = "practiseNextExercise";
        control.className = "btn btn--primary";
        control.textContent = "Next exercise";
        container.appendChild(control);
        control.addEventListener("click", () => {
            setExerciseMode(practiseState.mode);
            control.remove();
        });
    }
}

function hideClozeWordBar() {
    const bar = document.getElementById("practiseClozeWordBar");
    const words = document.getElementById("practiseClozeWords");
    bar?.classList.add("is-hidden");
    if (words) {
        words.innerHTML = "";
    }
}

function renderExerciseVisibility() {
    const flashcards = document.getElementById("practiseFlashcards");
    const cloze = document.getElementById("practiseClozeBlock");
    if (!flashcards || !cloze) {
        return;
    }
    flashcards.classList.toggle("is-hidden", !isFlashMode(practiseState.mode));
    cloze.classList.toggle("is-hidden", practiseState.mode !== "cloze");
}

function setExerciseMode(mode) {
    if (!isFlashMode(mode) && mode !== "cloze") {
        return;
    }
    practiseState.mode = mode;
    practiseState.awaitingNext = false;
    const nextButton = document.getElementById("practiseNextExercise");
    nextButton?.remove();
    renderExerciseVisibility();

    if (isFlashMode(mode)) {
        practiseState.aiQuestion = null;
        practiseState.aiAllowSelection = true;
        prepareAiPractiseQuestion();
    } else {
        practiseState.clozeQuestion = null;
        prepareClozeQuestion();
    }

    const modeButtons = document.querySelectorAll(".practise__mode-card");
    modeButtons.forEach((btn) => {
        btn.classList.toggle("practise__mode-card--active", btn.dataset.mode === practiseState.mode);
    });
    const modeLabel = document.getElementById("practiseModeLabel");
    if (modeLabel) {
        modeLabel.textContent = getModeLabel(practiseState.mode);
    }
}

async function prepareClozeQuestion() {
    if (
        practiseState.entries.length === 0 ||
        practiseState.clozeLoading ||
        !authState.authenticated ||
        practiseState.mode !== "cloze" ||
        !practiseState.modeSelected
    ) {
        renderClozeQuestion();
        return;
    }

    if (practiseState.clozeQuestion) {
        renderClozeQuestion();
        return;
    }

    practiseState.clozeLoading = true;
    practiseState.clozeQuestion = null;

    const target = selectPractiseTarget();

    if (!target) {
        practiseState.clozeLoading = false;
        renderClozeQuestion();
        return;
    }

    setActiveEntry(target.id);
    resetCurrentExerciseTracking();
    markEntrySeenForProbability(target.id);

    try {
        const response = await fetch("/practise/cloze", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ entry_id: target.id }),
        });

        if (response.status === 401) {
            updateAuthState(false, null);
            return;
        }

        const data = await response.json();
        if (!response.ok) {
            console.error("Cloze practise error:", data.error);
            return;
        }

        practiseState.clozeQuestion = {
            entryId: target.id,
            prompt: data.prompt || "",
            answer: toDisplayText(data.answer || ""),
            hintEnglish: toDisplayText(data.hint_en || target.text || ""),
        };
        renderClozeQuestion();
    } catch (error) {
        console.error("Error preparing cloze practise:", error);
    } finally {
        practiseState.clozeLoading = false;
        if (!practiseState.clozeQuestion) {
            renderClozeQuestion();
        }
    }
}

function setAiPractiseLoading(message = "Asking AI for matching flashcards…") {
    const prompt = document.getElementById("practiseAiPrompt");
    const options = document.getElementById("practiseAiOptions");
    const feedback = document.getElementById("practiseAiFeedback");
    const nextButton = document.getElementById("practiseAiNextButton");

    if (prompt) {
        prompt.textContent = message;
    }
    if (options) {
        options.innerHTML = "";
    }
    if (feedback) {
        feedback.textContent = "";
    }
    renderNewWordNotice(null);
    nextButton?.setAttribute("disabled", "true");
}

function showAiPractiseError(message) {
    const prompt = document.getElementById("practiseAiPrompt");
    const feedback = document.getElementById("practiseAiFeedback");
    const nextButton = document.getElementById("practiseAiNextButton");

    if (prompt) {
        prompt.textContent = message;
    }
    if (feedback) {
        feedback.textContent = "";
    }
    renderNewWordNotice(null);
    nextButton?.removeAttribute("disabled");
}

async function prepareAiPractiseQuestion() {
    if (
        practiseState.entries.length === 0 ||
        practiseState.aiLoading ||
        !authState.authenticated ||
        !isFlashMode(practiseState.mode) ||
        !practiseState.modeSelected
    ) {
        return;
    }

    practiseState.aiLoading = true;
    practiseState.aiQuestion = null;
    setAiPractiseLoading();

    const target = selectPractiseTarget();

    if (!target) {
        practiseState.aiLoading = false;
        showAiPractiseError("No entries available. Add words to practise.");
        return;
    }

    setActiveEntry(target.id);
    resetCurrentExerciseTracking();
    markEntrySeenForProbability(target.id);

    try {
        const response = await fetch("/practise/ai", {
            method: "POST",
            headers: {
                "Content-Type": "application/json",
            },
            body: JSON.stringify({ entry_id: target.id }),
        });

        if (response.status === 401) {
            updateAuthState(false, null);
            return;
        }

        const data = await response.json();
        if (!response.ok) {
            showAiPractiseError(data.error || "AI practise is unavailable right now.");
            return;
        }

        const mappedOptions = (data.options || []).map((option) => ({
            id: option.id,
            label: toDisplayText(option.label),
            translation: toDisplayText(option.metadata?.translation),
            isCorrect: Boolean(option.is_correct),
            metadata: option.metadata || {},
        }));

        if (mappedOptions.length < 4) {
            showAiPractiseError("The AI did not return enough flashcards. Try again.");
            return;
        }

        const questionType = practiseState.mode === "flash_da" ? "da_to_en" : "en_to_da";
        const targetEnglish = toDisplayText(data.target_text || "");
        const targetDanish = toDisplayText(data.prompt || target.translation || "");

        practiseState.aiQuestion = {
            entryId: target.id,
            prompt: questionType === "en_to_da" ? targetEnglish : targetDanish,
            partOfSpeech: toDisplayText(data.part_of_speech || "word"),
            questionType,
            targetEnglish,
            targetDanish,
            options: shuffle(mappedOptions),
        };
        practiseState.awaitingNext = false;
        practiseState.aiAllowSelection = true;
        renderAiPractiseQuestion();
    } catch (error) {
        console.error("Error preparing AI practise:", error);
        showAiPractiseError("Unable to contact the AI practise service.");
    } finally {
        practiseState.aiLoading = false;
    }
}

function renderAiPractiseQuestion() {
    const question = practiseState.aiQuestion;
    const prompt = document.getElementById("practiseAiPrompt");
    const options = document.getElementById("practiseAiOptions");
    const feedback = document.getElementById("practiseAiFeedback");

    if (!question || !prompt || !options || !feedback) {
        renderNewWordNotice(null);
        return;
    }
    renderNewWordNotice(question.entryId);

    const partOfSpeech = question.partOfSpeech || "word";
    const posLabel = partOfSpeech;
    const isEnToDa = question.questionType === "en_to_da";

    if (isEnToDa) {
        prompt.textContent = `How is "${question.targetEnglish}" in Danish?`;
    } else {
        prompt.textContent = `What does ${question.targetDanish || question.prompt} mean?`;
    }
    feedback.textContent = "";
    options.innerHTML = "";
    options.classList.toggle("practise__options--disabled", practiseState.awaitingNext);

    question.options.forEach((option) => {
        const wrapper = document.createElement("div");
        wrapper.className = "practise__card-wrapper";

        const button = document.createElement("button");
        button.type = "button";
        button.className = "practise__card";
        button.dataset.optionId = option.id;

        const meta = document.createElement("span");
        meta.className = "practise__card-meta";
        meta.textContent = posLabel;

        const label = document.createElement("span");
        label.className = "practise__card-label";
        const optionLabel = isEnToDa
            ? toDisplayText(option.translation || option.label)
            : toDisplayText(option.label);
        label.textContent = optionLabel || "…";

        button.addEventListener("click", () => handleAiPractiseSelection(option.id, button));
        button.appendChild(meta);
        button.appendChild(label);
        wrapper.appendChild(button);

        const englishValue = toDisplayText(option.label);
        const danishValue = toDisplayText(option.translation || option.metadata?.translation || "");
        const presentedValue = optionLabel;

        const addButton = document.createElement("button");
        addButton.type = "button";
        addButton.className = "practise__card-add is-hidden";
        addButton.textContent = "+";
        addButton.title = "Add to dictionary";
        addButton.addEventListener("click", (event) => {
            event.stopPropagation();
            if (isEnToDa) {
            openAddWordModal({
                english: "",
                danish: presentedValue,
                isExternalInput: false,
            });
        } else {
            openAddWordModal({
                english: presentedValue,
                danish: "",
                isExternalInput: false,
            });
        }
        });

        wrapper.appendChild(addButton);
        options.appendChild(wrapper);
    });

    renderExerciseVisibility();
    revealDistractorAddButtons();
}

async function handleAiPractiseSelection(optionId, button) {
    if (!practiseState.aiQuestion || !practiseState.aiAllowSelection) {
        return;
    }

    const feedback = document.getElementById("practiseAiFeedback");
    const options = document.getElementById("practiseAiOptions");
    if (!feedback || !options) {
        return;
    }

    const chosen = practiseState.aiQuestion.options.find((opt) => opt.id === optionId);
    if (!chosen) {
        return;
    }

    if (chosen.isCorrect) {
        practiseState.aiAllowSelection = false;
        feedback.textContent = "Nice! That's your word. Tap next exercise.";
        Array.from(options.querySelectorAll(".practise__card")).forEach((card) =>
            card.setAttribute("disabled", "true")
        );
        button.classList.add("practise__card--correct");
        practiseState.awaitingNext = true;
        options.classList.add("practise__options--disabled");
        renderNextExerciseButton();
        revealDistractorAddButtons();
        await finalizeExerciseCompletion(
            practiseState.mode === "flash_da" ? "flash_da" : "flash_en",
            true,
            practiseState.aiQuestion.entryId
        );
        markEntryResult(practiseState.aiQuestion.entryId, true);
    } else {
        button.classList.add("practise__card--incorrect");
        feedback.textContent = "That's one of the new words. Try again.";
        setTimeout(() => button.classList.remove("practise__card--incorrect"), 900);
        registerExerciseIncorrectAttempt();
        markEntryIncorrectOnce(practiseState.aiQuestion.entryId);
    }
}

function revealDistractorAddButtons() {
    const options = document.getElementById("practiseAiOptions");
    if (!options || !practiseState.aiQuestion) {
        return;
    }

    const shouldShow = practiseState.awaitingNext;

    options.querySelectorAll(".practise__card-wrapper").forEach((wrapper) => {
        const card = wrapper.querySelector(".practise__card");
        const addButton = wrapper.querySelector(".practise__card-add");
        if (!card || !addButton) {
            return;
        }
        const option = practiseState.aiQuestion.options.find(
            (opt) => opt.id === card.dataset.optionId
        );
        const showButton = Boolean(option) && shouldShow && !option.isCorrect;
        addButton.classList.toggle("is-hidden", !showButton);
    });
}

function showStatus(element, message, isError = true) {
    if (!element) {
        return;
    }
    element.textContent = message || "";
    element.style.color = isError ? "#731f23" : "#195e5b";
}

function clearEntriesList(message = "No entries saved yet.") {
    const list = document.getElementById("entriesList");
    if (!list) {
        return;
    }
    list.innerHTML = `<li>${message}</li>`;
}

function getTranslationResultElement() {
    const direction = getTranslationDirection();
    const id = direction === "en-da" ? "translationResultDanish" : "translationResultEnglish";
    return document.getElementById(id);
}

function hideAllTranslationMessages() {
    setTranslationMessage("", document.getElementById("translationResultEnglish"));
    setTranslationMessage("", document.getElementById("translationResultDanish"));
}

function getTranslationDirection() {
    return translationState.direction === "da-en" ? "da-en" : "en-da";
}

function setTranslationMessage(message = "", element = null) {
    const result = element || getTranslationResultElement();
    if (!result) {
        return;
    }
    result.textContent = message || "";
    result.classList.toggle("translation-suggestion--hidden", !message);
}

function setTranslationDirection(direction = "da-en") {
    const normalized = direction === "da-en" ? "da-en" : "en-da";
    if (translationState.direction === normalized) {
        updateTranslateButtonText();
        updateCaptureFieldModes();
        return;
    }
    translationState.direction = normalized;
    translationState.targetFieldId = normalized === "en-da" ? "danishInput" : "englishInput";
    translationState.inlineApplied = false;
    translationState.suggestion = "";
    hideAllTranslationMessages();
    updateTranslateButtonText();
    document.getElementById("captureCard")?.classList.toggle("capture-card--en-da", normalized === "en-da");
    updateCaptureFieldModes();
}

const CAPTURE_PLACEHOLDER_IDS = {
    englishInput: "englishFieldPlaceholder",
    danishInput: "danishFieldPlaceholder",
};

function renderCaptureFieldPlaceholder(fieldId, field, isSource) {
    const placeholder = document.getElementById(CAPTURE_PLACEHOLDER_IDS[fieldId]);
    if (!field || !placeholder) {
        return;
    }

    const suggestion =
        !isSource && translationState.targetFieldId === fieldId ? toDisplayText(translationState.suggestion || "") : "";
    const currentValue = toDisplayText(field.value || "");

    if (suggestion && suggestion !== currentValue) {
        // A fresh suggestion is available that differs from what's here now — offer it
        // as a single pressable pill (no separate edit button needed).
        placeholder.classList.remove("is-hidden");
        placeholder.innerHTML = "";
        const pill = document.createElement("button");
        pill.type = "button";
        pill.className = "capture__suggestion-pill capture__suggestion-pill--pressable";
        pill.textContent = `Use: ${suggestion}`;
        pill.addEventListener("click", () => {
            field.disabled = false;
            field.value = suggestion;
            field.dispatchEvent(new Event("input", { bubbles: true }));
            // See the spellcheck-suggestion handler above: skip refocusing so mobile
            // doesn't reopen the keyboard and ghost-tap the pronounce button.
        });
        placeholder.appendChild(pill);
    } else {
        placeholder.classList.add("is-hidden");
        placeholder.innerHTML = "";
    }
}

function updateCaptureFieldModes() {
    const { englishField, danishField } = getFieldsByDirection();
    const direction = getTranslationDirection();
    const sourceField = direction === "en-da" ? englishField : danishField;
    const targetField = direction === "en-da" ? danishField : englishField;

    // Only the target field is ever gated — the source (initial) field must always be
    // enabled, even if it was previously acting as the disabled target before a swap.
    if (sourceField) {
        sourceField.disabled = false;
    }
    if (targetField) {
        const sourceHasText = !!toDisplayText(sourceField?.value || "");
        targetField.disabled = !sourceHasText;
        if (!sourceHasText) {
            // Source got cleared back out — don't leave the previous word's leftover
            // translation sitting in the now-disabled target field.
            if (toDisplayText(targetField.value)) {
                targetField.value = "";
            }
            if (translationState.targetFieldId === targetField.id) {
                translationState.suggestion = "";
                translationState.inlineApplied = false;
            }
            hideSpellcheckSuggestion(targetField.id);
        }
    }

    renderCaptureFieldPlaceholder("englishInput", englishField, englishField === sourceField);
    renderCaptureFieldPlaceholder("danishInput", danishField, danishField === sourceField);
}

function resolveTranslationDirection() {
    const { englishField, danishField } = getFieldsByDirection();
    const englishText = toDisplayText(englishField?.value || "");
    const danishText = toDisplayText(danishField?.value || "");
    let direction = getTranslationDirection();

    if (englishText && !danishText) {
        direction = "en-da";
    } else if (!englishText && danishText) {
        direction = "da-en";
    }

    setTranslationDirection(direction);

    return {
        direction,
        sourceField: direction === "en-da" ? englishField : danishField,
        targetField: direction === "en-da" ? danishField : englishField,
    };
}

function toggleTranslationDirection() {
    const nextDirection = getTranslationDirection() === "en-da" ? "da-en" : "en-da";
    setTranslationDirection(nextDirection);
}

function updateTranslateButtonText() {
    const translateButton = document.getElementById("translateButton");
    if (!translateButton) {
        return;
    }
    const targetLabel = getTranslationDirection() === "en-da" ? "Danish" : "English";
    translateButton.textContent = `Translate to ${targetLabel}`;
}

function handleTranslationFieldInput(fieldId) {
    if (!fieldId) {
        return;
    }
    const field = document.getElementById(fieldId);
    if (translationState.targetFieldId === fieldId && translationState.suggestion) {
        const value = toDisplayText(field?.value || "");
        if (value !== translationState.suggestion) {
            translationState.inlineApplied = false;
        }
    }
    if (fieldId === "danishInput") {
        const hasText = !!toDisplayText(field?.value || "");
        document.getElementById("capturePronounceButton")?.classList.toggle("is-hidden", !hasText);
    }
    updateCaptureFieldModes();

    hideSpellcheckSuggestion(fieldId);
    scheduleSpellcheck(fieldId);

    const { english, danish } = getCaptureTranslationPair();
    if (english && danish) {
        showCaptureExamplesSection();
    }
}

const SPELLCHECK_SUGGESTION_ELEMENT_IDS = {
    englishInput: "englishSpellcheckSuggestion",
    danishInput: "danishSpellcheckSuggestion",
};

const spellcheckState = {
    englishInput: { timer: null, lastChecked: "" },
    danishInput: { timer: null, lastChecked: "" },
};

function hideSpellcheckSuggestion(fieldId) {
    const el = document.getElementById(SPELLCHECK_SUGGESTION_ELEMENT_IDS[fieldId]);
    if (el) {
        el.classList.add("is-hidden");
        el.innerHTML = "";
    }
}

function showSpellcheckSuggestion(fieldId, suggestion) {
    const el = document.getElementById(SPELLCHECK_SUGGESTION_ELEMENT_IDS[fieldId]);
    if (!el) {
        return;
    }
    el.innerHTML = "";
    el.appendChild(document.createTextNode("Did you mean "));
    const word = document.createElement("button");
    word.type = "button";
    word.className = "spellcheck-suggestion__word";
    word.textContent = suggestion;
    word.addEventListener("click", () => {
        const field = document.getElementById(fieldId);
        if (field) {
            field.value = suggestion;
            field.dispatchEvent(new Event("input", { bubbles: true }));
            // Deliberately not refocusing: on mobile that reopens the keyboard and
            // auto-scrolls the field into view, which can slide the pronounce button
            // (pinned to the textarea's top-right corner) under the finger and trigger
            // a ghost tap that plays the word's audio right after accepting a suggestion.
        }
    });
    el.appendChild(word);
    el.appendChild(document.createTextNode("?"));
    el.classList.remove("is-hidden");
}

function scheduleSpellcheck(fieldId) {
    const state = spellcheckState[fieldId];
    if (!state) {
        return;
    }
    if (state.timer) {
        clearTimeout(state.timer);
    }
    state.timer = setTimeout(() => runSpellcheck(fieldId), 700);
}

async function runSpellcheck(fieldId) {
    const field = document.getElementById(fieldId);
    const state = spellcheckState[fieldId];
    if (!field || !state) {
        return;
    }

    // Don't spellcheck a locked/collapsed placeholder field.
    if (field.classList.contains("is-hidden") || field.readOnly) {
        return;
    }

    const value = toDisplayText(field.value || "").trim();
    if (value.length < 2 || value === state.lastChecked) {
        return;
    }
    state.lastChecked = value;

    const language = fieldId === "danishInput" ? "da" : "en";
    try {
        const response = await fetch("/spellcheck", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ text: value, language }),
        });
        if (!response.ok) {
            return;
        }
        const data = await response.json();
        const suggestion = toDisplayText(data.suggestion || "").trim();

        // The field may have changed again while the request was in flight.
        if (toDisplayText(field.value || "").trim() !== value) {
            return;
        }
        if (suggestion && suggestion.toLowerCase() !== value.toLowerCase()) {
            showSpellcheckSuggestion(fieldId, suggestion);
        } else {
            hideSpellcheckSuggestion(fieldId);
        }
    } catch (err) {
        console.error("Spellcheck failed:", err);
    }
}

function getModeLabel(mode) {
    if (mode === "flash_da") {
        return "Flashcards: Danish prompts";
    }
    if (mode === "cloze") {
        return "Contextual sentences";
    }
    return "Flashcards: English prompts";
}

function getFieldsByDirection() {
    const englishField = document.getElementById("englishInput");
    const danishField = document.getElementById("danishInput");
    return { englishField, danishField };
}

function getCaptureTranslationPair() {
    const { englishField, danishField } = getFieldsByDirection();
    const direction = getTranslationDirection();
    const sourceField = direction === "en-da" ? englishField : danishField;
    const targetField = direction === "en-da" ? danishField : englishField;

    const sourceValue = toDisplayText(sourceField?.value || "");
    let targetValue = toDisplayText(targetField?.value || "");
    if (!targetValue && targetField && translationState.targetFieldId === targetField.id) {
        // Not unlocked yet, but a translation suggestion is available for this field.
        targetValue = toDisplayText(translationState.suggestion || "");
    }

    return {
        english: direction === "en-da" ? sourceValue : targetValue,
        danish: direction === "en-da" ? targetValue : sourceValue,
    };
}

async function translateText() {
    const { direction, sourceField, targetField } = resolveTranslationDirection();
    const input = toDisplayText(sourceField?.value || "");

    if (input === "") {
        const sourceLabel = direction === "en-da" ? "English" : "Danish";
        setTranslationMessage(`Type something in ${sourceLabel} first.`);
        return;
    }
    setTranslationMessage("");

    try {
        const response = await fetch("/translate", {
            method: "POST",
            headers: {
                "Content-Type": "application/json",
            },
            body: JSON.stringify({ text: input, direction }),
        });

        const data = await response.json();
        if (!response.ok) {
            throw new Error(data.error || "Translation failed");
        }
        const normalizedTranslation = toDisplayText(data.translation || "");
        const previousSuggestion = translationState.suggestion;
        const targetCurrentValue = toDisplayText(targetField?.value || "");
        // Only overwrite the target field automatically if it's empty or still holds the
        // last suggestion untouched; if the user already typed their own guess, offer the
        // new suggestion as a pressable pill instead of clobbering what they wrote.
        const targetIsUntouched = !targetCurrentValue || targetCurrentValue === previousSuggestion;

        translationState.suggestion = normalizedTranslation;
        translationState.targetFieldId = targetField?.id || "danishInput";
        translationState.inlineApplied = targetIsUntouched;

        if (targetField && targetIsUntouched) {
            targetField.disabled = false;
            targetField.value = normalizedTranslation;
            targetField.dispatchEvent(new Event("input", { bubbles: true }));
        } else {
            updateCaptureFieldModes();
        }

        const { english, danish } = getCaptureTranslationPair();
        if (english && danish) {
            showCaptureExamplesSection();
        }
    } catch (error) {
        console.error("Error:", error);
        setTranslationMessage("Error during translation");
    }
}

function clearEntryInputs() {
    const englishField = document.getElementById("englishInput");
    const danishField = document.getElementById("danishInput");

    if (englishField) {
        englishField.value = "";
    }
    if (danishField) {
        danishField.value = "";
    }
    hideAllTranslationMessages();
    translationState.suggestion = "";
    translationState.inlineApplied = false;
    translationState.targetFieldId = getTranslationDirection() === "en-da" ? "danishInput" : "englishInput";
    ["englishInput", "danishInput"].forEach((fieldId) => {
        hideSpellcheckSuggestion(fieldId);
        spellcheckState[fieldId].lastChecked = "";
        if (spellcheckState[fieldId].timer) {
            clearTimeout(spellcheckState[fieldId].timer);
            spellcheckState[fieldId].timer = null;
        }
    });
    document.getElementById("captureExamples")?.classList.add("is-hidden");
    captureExampleState.examples = [];
    renderCaptureExamplesList();
    document.getElementById("capturePronounceButton")?.classList.add("is-hidden");
    showStatus(document.getElementById("captureStatus"), "");
    updateCaptureFieldModes();
}

function showCaptureExamplesSection() {
    const section = document.getElementById("captureExamples");
    if (!section) {
        return;
    }
    if (section.classList.contains("is-hidden")) {
        captureExampleState.examples = [];
        renderCaptureExamplesList();
        section.classList.remove("is-hidden");
    }
}

function renderCaptureExamplesList() {
    const list = document.getElementById("captureExamplesList");
    const genButton = document.getElementById("captureExampleButton");
    const addButton = document.getElementById("captureExampleAddButton");
    if (!list || !genButton || !addButton) {
        return;
    }

    list.innerHTML = "";
    const examples = captureExampleState.examples;

    if (examples.length === 0) {
        list.innerHTML = '<p class="modal__example-empty">No examples yet.</p>';
        genButton.classList.remove("is-hidden");
        addButton.classList.add("is-hidden");
        return;
    }

    examples.forEach((ex, index) => {
        const item = document.createElement("div");
        item.className = "modal__example-item";

        const head = document.createElement("div");
        head.className = "modal__example-head modal__example-actions-row";

        const pronounce = document.createElement("button");
        pronounce.type = "button";
        pronounce.className = "icon-button modal__audio";
        pronounce.textContent = "🔊";
        pronounce.title = "Play pronunciation";
        pronounce.disabled = !ex.danish;
        pronounce.classList.toggle("is-hidden", !ex.danish);
        pronounce.addEventListener("click", () => playTtsText(ex.danish, pronounce));

        const danish = document.createElement("p");
        danish.className = "modal__example-text modal__example-text--danish";
        danish.textContent = formatDanishText(ex.danish);

        const deleteButton = document.createElement("button");
        deleteButton.type = "button";
        deleteButton.className = "modal__trash";
        deleteButton.title = "Remove example";
        deleteButton.textContent = "✕";
        deleteButton.addEventListener("click", () => {
            captureExampleState.examples.splice(index, 1);
            renderCaptureExamplesList();
        });

        head.appendChild(pronounce);
        head.appendChild(danish);
        head.appendChild(deleteButton);

        const english = document.createElement("p");
        english.className = "modal__example-text modal__example-text--small";
        english.textContent = ex.english || "";

        item.appendChild(head);
        item.appendChild(english);
        list.appendChild(item);
    });

    genButton.classList.add("is-hidden");
    addButton.classList.remove("is-hidden");
}

async function generateCaptureExample() {
    const genButton = document.getElementById("captureExampleButton");
    const addButton = document.getElementById("captureExampleAddButton");
    const list = document.getElementById("captureExamplesList");
    const { english, danish } = getCaptureTranslationPair();
    if (!english || !danish) {
        return;
    }

    const hadExamples = captureExampleState.examples.length > 0;
    const activeButton = hadExamples ? addButton : genButton;
    if (activeButton) {
        activeButton.setAttribute("disabled", "true");
        activeButton.textContent = "Generating…";
    }
    if (list && !hadExamples) {
        list.innerHTML = '<p class="modal__example-empty">Working on a Danish example…</p>';
    }

    try {
        const resp = await fetch("/examples/preview", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ english, danish }),
        });
        const data = await resp.json();
        if (!resp.ok) {
            if (list && !hadExamples) {
                list.innerHTML = `<p class="modal__example-empty">${escapeHtml(
                    data.error || "Could not load an example."
                )}</p>`;
            }
            return;
        }
        if (data.danish || data.english) {
            captureExampleState.examples.push({
                danish: toDisplayText(data.danish),
                english: toDisplayText(data.english),
            });
        }
    } catch (err) {
        console.error("Failed to fetch capture example:", err);
    } finally {
        renderCaptureExamplesList();
        if (genButton) {
            genButton.removeAttribute("disabled");
            genButton.textContent = "Get example use";
        }
        if (addButton) {
            addButton.removeAttribute("disabled");
            addButton.textContent = "Add another";
        }
    }
}

function resetProgressState(message = "Sign in to see your progress.") {
    progressState.totalCompleted = 0;
    progressState.byCollection = [];
    renderProgress(message);
}

function renderProgress(message = null) {
    const totalEl = document.getElementById("progressGoalsTotal");
    const breakdownEl = document.getElementById("progressGoalsBreakdown");
    const emptyEl = document.getElementById("progressGoalsEmpty");
    if (!breakdownEl) {
        return;
    }

    if (totalEl) {
        totalEl.textContent = (progressState.totalCompleted || 0).toString();
    }

    const rows = (progressState.byCollection || []).filter((row) => row.completed_count > 0);

    breakdownEl.innerHTML = "";

    if (rows.length === 0) {
        const empty = document.createElement("p");
        empty.className = "practise__empty-message";
        empty.id = "progressGoalsEmpty";
        empty.textContent =
            message ||
            (authState.authenticated
                ? "Complete a practice session to see where your progress comes from."
                : "Sign in to track your progress.");
        breakdownEl.appendChild(empty);
        return;
    }

    rows.forEach((row) => {
        const item = document.createElement("div");
        item.className = "progress__breakdown-row";
        item.innerHTML =
            `<span class="progress__breakdown-name">${escapeHtml(row.name)}</span>` +
            `<span class="progress__breakdown-count">${row.completed_count} completed</span>`;
        breakdownEl.appendChild(item);
    });
}

async function fetchProgress() {
    if (!authState.authenticated) {
        resetProgressState("Sign in to see your progress.");
        return;
    }

    progressState.loading = true;
    try {
        const response = await fetch("/progress/goals");

        if (response.status === 401) {
            updateAuthState(false, null);
            return;
        }

        const data = await response.json();
        progressState.totalCompleted = Number(data.total_completed) || 0;
        progressState.byCollection = Array.isArray(data.by_collection) ? data.by_collection : [];
        renderProgress();
    } catch (error) {
        console.error("Error fetching progress:", error);
        renderProgress("Unable to load progress right now.");
    } finally {
        progressState.loading = false;
    }
}

async function logExerciseCompletion(kind = "practise", attemptScore = 1, entryId = null, sessionKey = null) {
    if (!authState.authenticated) {
        return null;
    }
    try {
        const response = await fetch("/progress/exercise", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ kind, attempt_score: attemptScore, entry_id: entryId, session_key: sessionKey }),
        });
        if (response.status === 401) {
            updateAuthState(false, null);
            return null;
        }
        const data = await response.json();
        if (!response.ok) {
            return null;
        }
        fetchProgress();
        return {
            ok: true,
            probabilityScore: Number(data.probability_score),
        };
    } catch (error) {
        console.error("Error logging exercise completion:", error);
        return null;
    }
}

async function fetchGoals(isPageLoad = false) {
    if (!authState.authenticated) {
        return;
    }
    try {
        // The "refresh" flag only travels on the very first /goals call right after a
        // page load, so any demo-only server behavior tied to it fires once per refresh
        // instead of re-triggering on every subsequent fetch within the same session
        // (e.g. right after committing goals, which would otherwise undo them instantly).
        const response = await fetch(isPageLoad ? "/goals?refresh=1" : "/goals");
        if (response.status === 401) {
            updateAuthState(false, null);
            return;
        }
        const data = await response.json();
        goalsState.state = data.state;
        goalsState.weekStart = data.week_start;
        goalsState.weekEnd = data.week_end;
        goalsState.goals = Array.isArray(data.goals) ? data.goals : [];
        goalsState.catalog = Array.isArray(data.catalog) ? data.catalog : [];
        goalsState.loaded = true;
        renderGoalsPage();
    } catch (error) {
        console.error("Error fetching goals:", error);
    }
}

function formatGoalsDateRange(startIso, endIso) {
    if (!startIso || !endIso) {
        return "";
    }
    const start = new Date(`${startIso}T00:00:00`);
    const end = new Date(`${endIso}T00:00:00`);
    const sameYear = start.getFullYear() === end.getFullYear();
    const startStr = start.toLocaleDateString(undefined, { month: "short", day: "numeric" });
    const endStr = end.toLocaleDateString(
        undefined,
        sameYear ? { month: "short", day: "numeric" } : { month: "short", day: "numeric", year: "numeric" }
    );
    return `${startStr} – ${endStr}, ${end.getFullYear()}`;
}

function renderGoalsPage() {
    document.getElementById("goalsReviewPage")?.classList.toggle("is-hidden", goalsState.state !== "review");
    document.getElementById("goalsSetupPage")?.classList.toggle("is-hidden", goalsState.state !== "setup");
    document.getElementById("goalsActivePage")?.classList.toggle("is-hidden", goalsState.state !== "active");

    if (goalsState.state === "review") renderGoalsReview();
    if (goalsState.state === "setup") renderGoalsSetup();
    if (goalsState.state === "active") renderGoalsActive();
}

function renderGoalReviewItem(goal, met) {
    const item = document.createElement("div");
    item.className = `goal-item ${met ? "goal-item--met" : "goal-item--missed"}`;
    const badge = met
        ? `<span class="goal-item__badge goal-item__badge--met">🏆 Achieved</span>`
        : `<span class="goal-item__badge goal-item__badge--missed">Not met</span>`;
    item.innerHTML =
        `<div class="goal-item__row"><span class="goal-item__label">${escapeHtml(goal.label)}</span>${badge}</div>` +
        `<div class="practise__collection-goal-row">` +
        `<span class="practise__collection-goal-label">${goal.progress} / ${goal.target}</span>` +
        `</div>`;
    return item;
}

function renderGoalsReview() {
    const rangeEl = document.getElementById("goalsReviewRange");
    if (rangeEl) rangeEl.textContent = formatGoalsDateRange(goalsState.weekStart, goalsState.weekEnd);

    const list = document.getElementById("goalsReviewList");
    if (!list) return;
    list.innerHTML = "";

    const met = goalsState.goals.filter((goal) => goal.progress >= goal.target);
    const missed = goalsState.goals.filter((goal) => goal.progress < goal.target);

    if (met.length > 0) {
        const congrats = document.createElement("p");
        congrats.className = "goals__review-heading goals__review-heading--congrats";
        congrats.textContent =
            met.length === 1 ? "🎉 Congrats, you achieved a goal!" : `🎉 Congrats, you achieved ${met.length} goals!`;
        list.appendChild(congrats);
        met.forEach((goal) => list.appendChild(renderGoalReviewItem(goal, true)));
    }

    if (missed.length > 0) {
        const heading = document.createElement("p");
        heading.className = "goals__review-heading";
        heading.textContent = "Not met this time";
        list.appendChild(heading);
        missed.forEach((goal) => list.appendChild(renderGoalReviewItem(goal, false)));
    }
}

async function acknowledgeGoalsReview() {
    try {
        const response = await fetch("/goals/acknowledge-review", { method: "POST" });
        if (response.status === 401) { updateAuthState(false, null); return; }
        if (!response.ok) {
            alert("Unable to continue right now.");
            return;
        }
        await fetchGoals();
    } catch (error) {
        console.error("Error acknowledging goal review:", error);
    }
}

function renderGoalsSetup() {
    const rangeEl = document.getElementById("goalsSetupRange");
    if (rangeEl) rangeEl.textContent = formatGoalsDateRange(goalsState.weekStart, goalsState.weekEnd);

    goalsState.setupSelections = {};
    goalsState.catalog.forEach((item) => {
        goalsState.setupSelections[item.goal_type] = {
            included: item.preselected,
            target: item.recommended_target,
        };
    });

    const list = document.getElementById("goalsSetupList");
    if (!list) return;
    list.innerHTML = "";
    goalsState.catalog.forEach((item) => {
        const sel = goalsState.setupSelections[item.goal_type];
        const row = document.createElement("div");
        row.className = "goal-item goal-setup-row";
        row.innerHTML =
            `<label class="goal-setup-row__check">` +
            `<input type="checkbox" data-goal-type="${item.goal_type}" ${sel.included ? "checked" : ""}>` +
            `<span class="goal-item__label goal-setup-row__label">${escapeHtml(item.label)}</span>` +
            `</label>` +
            `<input type="number" min="1" class="goal-setup-target-input" data-goal-type="${item.goal_type}" value="${sel.target}">`;

        const checkbox = row.querySelector("input[type=checkbox]");
        const numberInput = row.querySelector("input[type=number]");
        const labelEl = row.querySelector(".goal-setup-row__label");

        checkbox.addEventListener("change", () => {
            goalsState.setupSelections[item.goal_type].included = checkbox.checked;
        });
        numberInput.addEventListener("input", () => {
            const n = parseInt(numberInput.value, 10);
            const target = Number.isFinite(n) && n >= 1 ? n : 1;
            goalsState.setupSelections[item.goal_type].target = target;
            const fmt = GOAL_LABEL_FORMATTERS[item.goal_type];
            if (fmt) labelEl.textContent = fmt(target);
        });

        list.appendChild(row);
    });
}

async function commitGoals() {
    const goals = Object.entries(goalsState.setupSelections)
        .filter(([, sel]) => sel.included)
        .map(([goal_type, sel]) => ({ goal_type, target: sel.target }));

    if (goals.length === 0) {
        alert("Select at least one goal to commit to.");
        return;
    }

    try {
        const response = await fetch("/goals/commit", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ goals }),
        });
        if (response.status === 401) { updateAuthState(false, null); return; }
        const data = await response.json();
        if (!response.ok) {
            alert(data.error || "Failed to commit goals.");
            return;
        }
        await fetchGoals();
    } catch (error) {
        console.error("Error committing goals:", error);
        alert("Unable to commit goals right now.");
    }
}

function renderGoalsActive() {
    const rangeEl = document.getElementById("goalsActiveRange");
    if (rangeEl) rangeEl.textContent = `${formatGoalsDateRange(goalsState.weekStart, goalsState.weekEnd)} · Resets every Monday`;

    const list = document.getElementById("goalsActiveList");
    if (!list) return;

    if (goalsState.goals.length === 0) {
        list.innerHTML = `<p class="practise__empty-message" id="goalsActiveEmpty">No goals committed this week.</p>`;
        return;
    }

    list.innerHTML = goalsState.goals.map((goal) => {
        const target = Number(goal.target) || 1;
        const progress = Number(goal.progress) || 0;
        const met = progress >= target;
        const color = GOAL_CATEGORY_COLORS[goal.goal_type] || "#6b7280";
        const style = met
            ? `background: ${color}; color: #ffffff;`
            : `background: #e5e7eb; color: #6b7280;`;
        return (
            `<div class="goals__active-tile${met ? " goals__active-tile--met" : ""}" style="${style}">` +
            (met ? `<span class="goals__active-badge">🏆</span>` : "") +
            `<span class="goals__active-label">${escapeHtml(goal.label)}</span>` +
            `<span class="goals__active-progress">${progress} / ${target}</span>` +
            `</div>`
        );
    }).join("");
}

async function fetchAchievementsHistory() {
    if (!authState.authenticated) {
        return;
    }
    try {
        const response = await fetch("/goals/history");
        if (response.status === 401) {
            updateAuthState(false, null);
            return;
        }
        const data = await response.json();
        achievementsState.weeks = Array.isArray(data.weeks) ? data.weeks : [];
        achievementsState.summary = data.summary || null;
        achievementsState.loaded = true;
        renderAchievementsGrid();
        // fetchEntries() usually resolves before this call does, so the "Words added" /
        // "Sessions completed" stat tiles need a second render pass here once the real
        // summary is in — otherwise they're stuck at the placeholder 0 from that earlier
        // render, which ran before achievementsState.summary was populated.
        renderAchievementsMasteredStat();
    } catch (error) {
        console.error("Error fetching achievements history:", error);
    }
}

async function fetchAchievementsTimeline() {
    if (!authState.authenticated) {
        return;
    }
    try {
        const response = await fetch("/achievements/timeline");
        if (response.status === 401) {
            updateAuthState(false, null);
            return;
        }
        const data = await response.json();
        achievementsState.timeline = Array.isArray(data.points) ? data.points : [];
        renderAchievementsTimelineChart(achievementsState.timeline);
    } catch (error) {
        console.error("Error fetching achievements timeline:", error);
    }
}

const ACHIEVEMENTS_CHART_SERIES = [
    { key: "words_added", label: "Words added", color: "#77357a" },
    { key: "words_mastered", label: "Words mastered", color: "rgba(119, 53, 122, 0.45)" },
];

function computeChartNiceMax(value) {
    if (value <= 5) {
        return 5;
    }
    const magnitude = 10 ** Math.floor(Math.log10(value));
    const residual = value / magnitude;
    // Finer-grained steps than the classic 1/2/5/10 — that table could overshoot a value
    // like 201 all the way up to 500 (residual 2.01 rounding to the 5 bucket), leaving the
    // chart mostly empty. These extra steps cap the worst-case overshoot to ~50%.
    const steps = [1, 1.5, 2, 2.5, 3, 4, 5, 6, 8, 10];
    const niceResidual = steps.find((step) => residual <= step) ?? 10;
    return niceResidual * magnitude;
}

function formatChartDate(date, long = false) {
    return date.toLocaleDateString(
        undefined,
        long ? { month: "short", day: "numeric", year: "numeric" } : { month: "short", day: "numeric" }
    );
}

function renderAchievementsTimelineChart(points) {
    const svg = document.getElementById("achievementsChartSvg");
    const legend = document.getElementById("achievementsChartLegend");
    const tooltip = document.getElementById("achievementsChartTooltip");
    const emptyEl = document.getElementById("achievementsChartEmpty");
    const wrap = document.getElementById("achievementsChartWrap");
    if (!svg || !legend || !tooltip || !emptyEl || !wrap) {
        return;
    }

    svg.innerHTML = "";
    tooltip.classList.add("is-hidden");

    if (!points || points.length === 0) {
        svg.classList.add("is-hidden");
        legend.innerHTML = "";
        emptyEl.classList.remove("is-hidden");
        return;
    }
    svg.classList.remove("is-hidden");
    emptyEl.classList.add("is-hidden");

    legend.innerHTML = "";
    ACHIEVEMENTS_CHART_SERIES.forEach((series) => {
        const item = document.createElement("div");
        item.className = "achievements__chart-legend-item";
        const swatch = document.createElement("span");
        swatch.className = "achievements__chart-legend-swatch";
        swatch.style.background = series.color;
        const label = document.createElement("span");
        label.textContent = series.label;
        item.appendChild(swatch);
        item.appendChild(label);
        legend.appendChild(item);
    });

    const width = 600;
    const height = 240;
    const marginLeft = 36;
    const marginRight = 12;
    const marginTop = 12;
    const marginBottom = 26;
    const plotWidth = width - marginLeft - marginRight;
    const plotHeight = height - marginTop - marginBottom;

    const dates = points.map((p) => new Date(`${p.date}T00:00:00`));
    const t0 = dates[0].getTime();
    const t1 = dates[dates.length - 1].getTime();
    const span = Math.max(t1 - t0, 24 * 3600 * 1000);

    const maxValue = Math.max(
        1,
        ...points.map((p) => Math.max(p.words_added, p.words_mastered))
    );
    const niceMax = computeChartNiceMax(maxValue);

    const xForIndex = (i) => marginLeft + ((dates[i].getTime() - t0) / span) * plotWidth;
    const xForDate = (d) => marginLeft + ((d.getTime() - t0) / span) * plotWidth;
    const yForValue = (v) => marginTop + plotHeight - (v / niceMax) * plotHeight;

    const svgNS = "http://www.w3.org/2000/svg";

    const gridSteps = 4;
    for (let i = 0; i <= gridSteps; i += 1) {
        const value = Math.round((niceMax / gridSteps) * i);
        const y = yForValue(value);

        const line = document.createElementNS(svgNS, "line");
        line.setAttribute("x1", marginLeft);
        line.setAttribute("x2", width - marginRight);
        line.setAttribute("y1", y);
        line.setAttribute("y2", y);
        line.setAttribute("stroke", "#c9c8c0");
        line.setAttribute("stroke-width", "1");
        line.setAttribute("stroke-dasharray", "3 4");
        line.setAttribute("stroke-opacity", "0.5");
        svg.appendChild(line);

        const text = document.createElementNS(svgNS, "text");
        text.setAttribute("x", marginLeft - 8);
        text.setAttribute("y", y + 3);
        text.setAttribute("text-anchor", "end");
        text.setAttribute("font-size", "10");
        text.setAttribute("fill", "#898781");
        text.textContent = String(value);
        svg.appendChild(text);
    }

    const monthTicks = [];
    const firstTick = new Date(dates[0].getFullYear(), dates[0].getMonth(), 1);
    for (let d = firstTick; d.getTime() <= dates[dates.length - 1].getTime(); d = new Date(d.getFullYear(), d.getMonth() + 1, 1)) {
        monthTicks.push(d);
    }
    monthTicks.forEach((tickDate) => {
        const x = xForDate(tickDate);
        const text = document.createElementNS(svgNS, "text");
        text.setAttribute("x", String(Math.min(Math.max(x, marginLeft + 14), width - marginRight - 14)));
        text.setAttribute("y", String(height - marginBottom + 16));
        text.setAttribute("text-anchor", "middle");
        text.setAttribute("font-size", "10");
        text.setAttribute("fill", "#898781");
        text.textContent = formatChartDate(tickDate);
        svg.appendChild(text);
    });

    const axisLine = document.createElementNS(svgNS, "line");
    axisLine.setAttribute("x1", marginLeft);
    axisLine.setAttribute("x2", width - marginRight);
    axisLine.setAttribute("y1", String(marginTop + plotHeight));
    axisLine.setAttribute("y2", String(marginTop + plotHeight));
    axisLine.setAttribute("stroke", "#c3c2b7");
    axisLine.setAttribute("stroke-width", "1");
    svg.appendChild(axisLine);

    const defs = document.createElementNS(svgNS, "defs");
    svg.appendChild(defs);

    const baseY = marginTop + plotHeight;

    ACHIEVEMENTS_CHART_SERIES.forEach((series, seriesIndex) => {
        const gradientId = `achievementsChartGradient-${series.key}`;
        const gradient = document.createElementNS(svgNS, "linearGradient");
        gradient.setAttribute("id", gradientId);
        gradient.setAttribute("x1", "0");
        gradient.setAttribute("y1", "0");
        gradient.setAttribute("x2", "0");
        gradient.setAttribute("y2", "1");
        const stopTop = document.createElementNS(svgNS, "stop");
        stopTop.setAttribute("offset", "0%");
        stopTop.setAttribute("stop-color", series.color);
        stopTop.setAttribute("stop-opacity", "0.32");
        const stopBottom = document.createElementNS(svgNS, "stop");
        stopBottom.setAttribute("offset", "100%");
        stopBottom.setAttribute("stop-color", series.color);
        stopBottom.setAttribute("stop-opacity", "0");
        gradient.appendChild(stopTop);
        gradient.appendChild(stopBottom);
        defs.appendChild(gradient);

        const lineCoords = points.map((p, i) => [xForIndex(i), yForValue(p[series.key])]);

        const areaPoints = [
            `${lineCoords[0][0]},${baseY}`,
            ...lineCoords.map(([x, y]) => `${x},${y}`),
            `${lineCoords[lineCoords.length - 1][0]},${baseY}`,
        ];
        const area = document.createElementNS(svgNS, "polygon");
        area.setAttribute("points", areaPoints.join(" "));
        area.setAttribute("fill", `url(#${gradientId})`);
        area.setAttribute("stroke", "none");
        svg.appendChild(area);

        const polyline = document.createElementNS(svgNS, "polyline");
        polyline.setAttribute("points", lineCoords.map(([x, y]) => `${x},${y}`).join(" "));
        polyline.setAttribute("fill", "none");
        polyline.setAttribute("stroke", series.color);
        polyline.setAttribute("stroke-width", "3");
        polyline.setAttribute("stroke-linecap", "round");
        polyline.setAttribute("stroke-linejoin", "round");
        svg.appendChild(polyline);

        const lastIndex = points.length - 1;
        const lastX = xForIndex(lastIndex);
        const lastY = yForValue(points[lastIndex][series.key]);

        const glow = document.createElementNS(svgNS, "circle");
        glow.setAttribute("cx", String(lastX));
        glow.setAttribute("cy", String(lastY));
        glow.setAttribute("r", "6");
        glow.setAttribute("fill", series.color);
        glow.classList.add("achievements__chart-enddot-glow");
        glow.style.animationDelay = `${seriesIndex * 0.3}s`;
        svg.appendChild(glow);

        const dot = document.createElementNS(svgNS, "circle");
        dot.setAttribute("cx", String(lastX));
        dot.setAttribute("cy", String(lastY));
        dot.setAttribute("r", "4.5");
        dot.setAttribute("fill", series.color);
        dot.setAttribute("stroke", "#fcfcfb");
        dot.setAttribute("stroke-width", "2");
        svg.appendChild(dot);
    });

    const crosshair = document.createElementNS(svgNS, "line");
    crosshair.setAttribute("y1", String(marginTop));
    crosshair.setAttribute("y2", String(marginTop + plotHeight));
    crosshair.setAttribute("stroke", "#c3c2b7");
    crosshair.setAttribute("stroke-width", "1");
    crosshair.style.display = "none";
    svg.appendChild(crosshair);

    const overlay = document.createElementNS(svgNS, "rect");
    overlay.setAttribute("x", String(marginLeft));
    overlay.setAttribute("y", String(marginTop));
    overlay.setAttribute("width", String(plotWidth));
    overlay.setAttribute("height", String(plotHeight));
    overlay.setAttribute("fill", "transparent");
    svg.appendChild(overlay);

    function updateTooltip(clientX) {
        const rect = svg.getBoundingClientRect();
        if (!rect.width) {
            return;
        }
        const scaleX = width / rect.width;
        const svgX = (clientX - rect.left) * scaleX;
        let nearest = 0;
        let nearestDist = Infinity;
        points.forEach((_, i) => {
            const dist = Math.abs(xForIndex(i) - svgX);
            if (dist < nearestDist) {
                nearestDist = dist;
                nearest = i;
            }
        });

        const x = xForIndex(nearest);
        crosshair.setAttribute("x1", String(x));
        crosshair.setAttribute("x2", String(x));
        crosshair.style.display = "block";

        const point = points[nearest];
        tooltip.innerHTML = "";
        const dateLine = document.createElement("div");
        dateLine.textContent = formatChartDate(dates[nearest], true);
        tooltip.appendChild(dateLine);
        ACHIEVEMENTS_CHART_SERIES.forEach((series) => {
            const row = document.createElement("div");
            const strong = document.createElement("strong");
            strong.textContent = String(point[series.key]);
            row.appendChild(strong);
            row.appendChild(document.createTextNode(` ${series.label.toLowerCase()}`));
            tooltip.appendChild(row);
        });
        tooltip.classList.remove("is-hidden");

        const wrapRect = wrap.getBoundingClientRect();
        const pxX = (x / width) * wrapRect.width;
        const topValue = Math.max(point.words_added, point.words_mastered);
        const pxY = (yForValue(topValue) / height) * wrapRect.height;
        tooltip.style.left = `${pxX}px`;
        tooltip.style.top = `${Math.max(pxY - 8, 10)}px`;
    }

    overlay.addEventListener("pointermove", (event) => updateTooltip(event.clientX));
    overlay.addEventListener("pointerleave", () => {
        crosshair.style.display = "none";
        tooltip.classList.add("is-hidden");
    });
}

const GOAL_CATEGORY_COLORS = {
    add_words: "#77357a", // Velvet Purple
    practice_words: "#3b6e8f", // Steel Blue
    master_words: "#b8863a", // Amber Gold
    complete_sessions: "#195e5b", // Stormy Teal
    complete_collections: "#a15568", // Dusty Rose
    practice_collections: "#5c7a4f", // Muted Sage
};

const GOAL_SHORT_LABELS = {
    add_words: "new words",
    practice_words: "words practiced",
    master_words: "words mastered",
    complete_sessions: "sessions completed",
    complete_collections: "collections completed",
    practice_collections: "collections practiced",
};

// Placeholder tiles shown until enough real completed goals accumulate to fill the grid.
const DEMO_ACHIEVEMENT_TILES = [
    { goal_type: "add_words", value: 10 },
    { goal_type: "complete_sessions", value: 15 },
    { goal_type: "practice_words", value: 30 },
    { goal_type: "master_words", value: 10 },
    { goal_type: "add_words", value: 8 },
    { goal_type: "practice_words", value: 20 },
    { goal_type: "complete_sessions", value: 12 },
    { goal_type: "master_words", value: 6 },
    { goal_type: "practice_words", value: 25 },
];

// Demo/showcase account only — real participants never see filler tiles.
const DEMO_ACCOUNT_USERNAME = "alona";

function renderAchievementsGrid() {
    const grid = document.getElementById("achievementsGrid");
    if (!grid) {
        return;
    }

    const realTiles = [];
    achievementsState.weeks.forEach((week) => {
        week.goals.forEach((goal) => {
            if (goal.met) {
                realTiles.push({ goal_type: goal.goal_type, value: goal.target });
            }
        });
    });

    const isDemoAccount = authState.username === DEMO_ACCOUNT_USERNAME;
    const tiles = realTiles.slice(0, 9);
    if (isDemoAccount && tiles.length < 9) {
        tiles.push(...DEMO_ACHIEVEMENT_TILES.slice(0, 9 - tiles.length));
    }

    if (tiles.length === 0) {
        const emptyTiles = Array.from({ length: 9 }, () => '<div class="achievements__grid-tile achievements__grid-tile--empty"></div>').join("");
        grid.innerHTML =
            emptyTiles +
            '<p class="achievements__grid-empty-message">Here there will be your achieved goals.</p>';
        return;
    }

    grid.innerHTML = tiles.map((tile) => {
        const color = GOAL_CATEGORY_COLORS[tile.goal_type] || "#6b7280";
        const label = GOAL_SHORT_LABELS[tile.goal_type] || tile.goal_type;
        return (
            `<div class="achievements__grid-tile" style="background: ${color};">` +
            `<span class="achievements__grid-value">${tile.value}</span>` +
            `<span class="achievements__grid-label">${escapeHtml(label)}</span>` +
            `</div>`
        );
    }).join("");
}


async function fetchCollections() {
    if (!authState.authenticated) {
        return;
    }
    try {
        const response = await fetch("/collections");
        if (response.status === 401) {
            updateAuthState(false, null);
            return;
        }
        const data = await response.json();
        collectionState.collections = Array.isArray(data.collections) ? data.collections : [];
        collectionState.loaded = true;
        populateCollectionDropdown("captureCollectionSelect", "captureNewCollectionName");
        populateCollectionDropdown("addWordCollectionSelect", "addWordNewCollectionName");
    } catch (error) {
        console.error("Error fetching collections:", error);
    }
}

function populateCollectionDropdown(selectId, newInputId) {
    const select = document.getElementById(selectId);
    const newInput = document.getElementById(newInputId);
    if (!select) return;
    const prev = select.value;
    select.innerHTML = "";

    const collections = collectionState.collections;
    const nonDefault = collections.filter((c) => c.name !== "Unsorted");
    const defaultColl = collections.find((c) => c.name === "Unsorted");
    const ordered = [...nonDefault];
    if (defaultColl) ordered.push(defaultColl);

    if (ordered.length === 0) {
        const placeholder = document.createElement("option");
        placeholder.value = "__default__";
        placeholder.textContent = "Unsorted";
        select.appendChild(placeholder);
    } else {
        ordered.forEach((coll) => {
            const opt = document.createElement("option");
            opt.value = String(coll.id);
            opt.textContent = coll.name;
            select.appendChild(opt);
        });
    }

    const newOpt = document.createElement("option");
    newOpt.value = "__new__";
    newOpt.textContent = "+ Add new collection...";
    select.appendChild(newOpt);

    if (prev && [...select.options].some((o) => o.value === prev)) {
        select.value = prev;
    }

    select.onchange = () => {
        if (newInput) {
            newInput.classList.toggle("is-hidden", select.value !== "__new__");
            if (select.value === "__new__") newInput.focus();
        }
    };
    if (newInput) {
        newInput.value = "";
        newInput.classList.add("is-hidden");
    }
}

async function createCollectionFromInput(inputId) {
    const name = (document.getElementById(inputId)?.value || "").trim();
    if (!name) return null;
    try {
        const res = await fetch("/collections", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ name }),
        });
        if (res.status === 401) { updateAuthState(false, null); return null; }
        const created = await res.json();
        if (!res.ok) { return null; }
        collectionState.collections.push({ id: created.id, name: created.name });
        populateCollectionDropdown("captureCollectionSelect", "captureNewCollectionName");
        populateCollectionDropdown("addWordCollectionSelect", "addWordNewCollectionName");
        return created.id;
    } catch (err) {
        console.error("Error creating collection:", err);
        return null;
    }
}

async function createCollectionFromPrompt() {
    const name = (prompt("New collection name:") || "").trim();
    if (!name) {
        return;
    }
    try {
        const response = await fetch("/collections", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ name }),
        });
        if (response.status === 401) { updateAuthState(false, null); return; }
        const data = await response.json();
        if (!response.ok) {
            alert(data.error || "Failed to create collection.");
            return;
        }
        await fetchCollections();
        renderPractiseCollections();
    } catch (err) {
        console.error("Error creating collection:", err);
        alert("Unable to create collection right now.");
    }
}

function openCaptureModal(collectionId, prefillDanish = "") {
    clearEntryInputs();
    const select = document.getElementById("captureCollectionSelect");
    if (select && collectionId != null) {
        const strId = String(collectionId);
        if ([...select.options].some((opt) => opt.value === strId)) {
            select.value = strId;
        }
    }

    if (prefillDanish) {
        setTranslationDirection("da-en");
        const danishField = document.getElementById("danishInput");
        if (danishField) {
            danishField.value = prefillDanish;
        }
        updateCaptureFieldModes();
        document.getElementById("capturePronounceButton")?.classList.remove("is-hidden");
    }

    document.getElementById("captureModal")?.classList.remove("modal--hidden");
    document.getElementById(prefillDanish ? "translateButton" : "danishInput")?.focus();
}

function closeCaptureModal() {
    document.getElementById("captureModal")?.classList.add("modal--hidden");
}

async function SaveToDatabase() {
    const { englishField, danishField } = getFieldsByDirection();
    const englishText = (englishField?.value ?? "").trim();
    const danishText = (danishField?.value ?? "").trim();
    const status = document.getElementById("captureStatus");

    if (!englishText || !danishText) {
        showStatus(status, "Please enter both English and Danish before saving.");
        return;
    }

    const select = document.getElementById("captureCollectionSelect");
    let collectionId = select?.value ?? null;

    if (collectionId === "__new__") {
        collectionId = await createCollectionFromInput("captureNewCollectionName");
        if (!collectionId) {
            showStatus(status, "Enter a name for the new collection.");
            return;
        }
    }

    if (!collectionId) {
        showStatus(status, "Please select a collection.");
        return;
    }

    showStatus(status, "Saving…", false);
    try {
        const response = await fetch("/save", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
                english: englishText,
                danish: danishText,
                is_external_input: true,
                collection_id: collectionId !== "__default__" ? collectionId : null,
            }),
        });
        if (response.status === 401) {
            updateAuthState(false, null);
            showStatus(status, "Please log in again to save.");
            return;
        }
        const result = await response.json();
        if (!response.ok || result.status !== "success") {
            showStatus(status, result.error || "Failed to save entry.");
            return;
        }
        clearEntryInputs();
        fetchEntries();
        fetchProgress();
    } catch (error) {
        console.error("Error saving entry:", error);
        showStatus(status, "Unable to save right now.");
    }
}

async function fetchEntries() {
    if (!authState.authenticated) {
        return;
    }

    try {
        const response = await fetch("/entries");

        if (response.status === 401) {
            updateAuthState(false, null);
            return;
        }

        const data = await response.json();
        renderEntries(data.entries);
        fetchProgress();
    } catch (error) {
        console.error("Error fetching entries:", error);
    }
}

function renderEntries(entries) {
    const normalizedEntries = normalizeEntries(entries);
    setPractiseEntries(normalizedEntries);
    renderPractiseCollections();
    if (collectionPractiseState.activeCollection) {
        renderCollectionEntries(collectionPractiseState.activeCollection.id);
    }
    renderAchievementsMasteredStat();
}

function renderAchievementsMasteredStat() {
    const masteredValueEl = document.getElementById("achievementsMasteredValue");
    if (!masteredValueEl) {
        return;
    }

    const summary = achievementsState.summary;
    const masteredEntries = practiseState.entries.filter((entry) => entry.is_mastered);

    masteredValueEl.textContent = summary ? summary.total_words_mastered : masteredEntries.length;
    document.getElementById("achievementsWordsAddedValue").textContent = summary ? summary.total_words_added : 0;
    document.getElementById("achievementsSessionsValue").textContent = summary ? summary.total_sessions_completed : 0;

    renderMasteredWordsList(masteredEntries);
}

function renderMasteredWordsList(masteredEntries) {
    const list = document.getElementById("masteredWordsList");
    if (!list) {
        return;
    }

    if (masteredEntries.length === 0) {
        list.innerHTML = "<li>No words mastered yet.</li>";
        return;
    }

    list.innerHTML = "";
    masteredEntries.forEach((entry) => {
        const item = document.createElement("li");
        item.setAttribute("role", "button");
        item.tabIndex = 0;

        const text = document.createElement("span");
        text.classList.add("entry-item__text");
        text.textContent = entry.translation || entry.text || "?";

        const selectHandler = () => {
            hideMasteredWordsModal();
            showEntryDetails(entry);
        };
        item.addEventListener("click", selectHandler);
        item.addEventListener("keydown", (event) => {
            if (event.key === "Enter" || event.key === " ") {
                event.preventDefault();
                selectHandler();
            }
        });

        item.appendChild(text);
        list.appendChild(item);
    });
}

function showMasteredWordsModal() {
    document.getElementById("masteredWordsModal")?.classList.remove("modal--hidden");
}

function hideMasteredWordsModal() {
    document.getElementById("masteredWordsModal")?.classList.add("modal--hidden");
}

// ── Collection-based practice ──────────────────────────────────────────────

function getCollectionEntries(collectionId) {
    return practiseState.entries.filter((e) => e.collection_id === collectionId);
}

function renderPractiseCollections() {
    const list = document.getElementById("practiseCollectionsList");
    if (!list) {
        return;
    }

    // Hide the Unsorted fallback bucket while it is empty; it reappears as soon
    // as a word lands in it, so nothing becomes unreachable.
    const collections = collectionState.collections.filter(
        (c) => c.name !== "Unsorted" || (Number(c.total_count) || 0) > 0
    );
    list.innerHTML = "";

    if (!authState.authenticated || collections.length === 0) {
        const msg = document.createElement("p");
        msg.className = "practise__empty-message";
        msg.textContent = authState.authenticated
            ? "Save words to a collection to start practising."
            : "Sign in to start practising.";
        list.appendChild(msg);
        return;
    }

    collections.forEach((coll) => {
        const btn = document.createElement("button");
        btn.type = "button";
        btn.className = "practise__collection-item";

        const total = Number(coll.total_count) || 0;
        const mastered = Number(coll.mastered_count) || 0;
        const pct = total > 0 ? Math.min(100, Math.round((mastered / total) * 100)) : 0;

        btn.innerHTML =
            `<div class="practise__collection-item-row">` +
            `<span class="practise__collection-name">${escapeHtml(coll.name)}</span>` +
            `<span class="practise__collection-goal-label">Mastered ${mastered} / ${total}</span>` +
            `</div>` +
            `<div class="practise__collection-progress-track">` +
            `<div class="practise__collection-progress-fill" style="width: ${pct}%"></div>` +
            `</div>`;
        btn.addEventListener("click", () => showCollectionDetail(coll));
        list.appendChild(btn);
    });
}

async function showCollectionDetail(collection) {
    collectionPractiseState.activeCollection = collection;

    const startBtn = document.getElementById("practiseStartBtn");
    if (startBtn) {
        startBtn.textContent = "Start learning session";
    }

    const nameEl = document.getElementById("practiseCollectionDetailName");
    if (nameEl) {
        nameEl.textContent = collection.name;
    }

    document.getElementById("practiseCollectionDeleteBtn")?.classList.toggle(
        "is-hidden",
        collection.name === "Unsorted"
    );

    renderMasterySection({
        mastered_count: collection.mastered_count ?? 0,
        total_count: collection.total_count ?? 0,
    });

    renderCollectionEntries(collection.id);

    document.getElementById("practiseCollectionsPage")?.classList.add("is-hidden");
    document.getElementById("practiseCollectionDetailPage")?.classList.remove("is-hidden");
    document.getElementById("practiseExercisePage")?.classList.add("is-hidden");

    try {
        const resp = await fetch(`/collections/${collection.id}/stats`);
        if (resp.ok) {
            const data = await resp.json();
            renderMasterySection(data);
        }
    } catch (err) {
        console.error("Failed to load collection stats:", err);
    }
}

function renderMasterySection(stats) {
    const total = Number(stats.total_count) || 0;
    const mastered = Number(stats.mastered_count) || 0;

    const labelEl = document.getElementById("practiseMasteryLabel");
    const fillEl = document.getElementById("practiseMasteryFill");

    if (labelEl) {
        labelEl.textContent = `Mastered ${mastered} out of ${total} item${total !== 1 ? "s" : ""}`;
    }
    if (fillEl) {
        const pct = total > 0 ? Math.min(100, Math.round((mastered / total) * 100)) : 0;
        fillEl.style.width = `${pct}%`;
        fillEl.classList.toggle("practise__goal-progress-fill--complete", total > 0 && mastered >= total);
    }
}

async function renameActiveCollection() {
    const collection = collectionPractiseState.activeCollection;
    if (!collection) {
        return;
    }
    const name = (prompt("Rename collection:", collection.name) || "").trim();
    if (!name || name === collection.name) {
        return;
    }
    try {
        const resp = await fetch(`/collections/${collection.id}`, {
            method: "PUT",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ name }),
        });
        if (resp.status === 401) { updateAuthState(false, null); return; }
        if (!resp.ok) {
            const data = await resp.json();
            alert(data.error || "Failed to rename collection.");
            return;
        }
        collection.name = name;
        const nameEl = document.getElementById("practiseCollectionDetailName");
        if (nameEl) nameEl.textContent = name;
        const startBtn = document.getElementById("practiseStartBtn");
        if (startBtn) startBtn.textContent = `Practice ${name}`;
        await fetchCollections();
    } catch (err) {
        console.error("Error renaming collection:", err);
        alert("Unable to rename collection right now.");
    }
}

async function deleteActiveCollection() {
    const collection = collectionPractiseState.activeCollection;
    if (!collection) {
        return;
    }
    if (!confirm(`Delete "${collection.name}"? Its words will move to your Unsorted collection.`)) {
        return;
    }
    try {
        const resp = await fetch(`/collections/${collection.id}`, { method: "DELETE" });
        if (resp.status === 401) { updateAuthState(false, null); return; }
        if (!resp.ok) {
            const data = await resp.json();
            alert(data.error || "Failed to delete collection.");
            return;
        }
        collectionPractiseState.activeCollection = null;
        await fetchCollections();
        await fetchEntries();
        backToCollections();
    } catch (err) {
        console.error("Error deleting collection:", err);
        alert("Unable to delete collection right now.");
    }
}

function backToCollections() {
    collectionPractiseState.activeCollection = null;
    document.getElementById("practiseCollectionsPage")?.classList.remove("is-hidden");
    document.getElementById("practiseCollectionDetailPage")?.classList.add("is-hidden");
    document.getElementById("practiseExercisePage")?.classList.add("is-hidden");
    renderPractiseCollections();
}

async function showPractiseCollections() {
    document.getElementById("practiseCollectionsPage")?.classList.remove("is-hidden");
    document.getElementById("practiseCollectionDetailPage")?.classList.add("is-hidden");
    document.getElementById("practiseExercisePage")?.classList.add("is-hidden");
    if (!collectionState.loaded) {
        await fetchCollections();
    }
    renderPractiseCollections();
}

function renderCollectionEntries(collectionId) {
    const list = document.getElementById("practiseCollectionEntries");
    const startBtn = document.getElementById("practiseStartBtn");
    if (!list) {
        return;
    }

    const entries = getCollectionEntries(collectionId);

    if (entries.length === 0) {
        list.innerHTML = "<li>No words in this collection yet.</li>";
        startBtn?.setAttribute("disabled", "true");
        return;
    }

    startBtn?.removeAttribute("disabled");
    list.innerHTML = "";

    entries.forEach((entry) => {
        const item = document.createElement("li");
        item.classList.add("entry-item");
        item.setAttribute("role", "button");
        item.tabIndex = 0;

        const text = document.createElement("span");
        text.classList.add("entry-item__text");
        text.textContent = entry.translation || "?";

        const deleteButton = document.createElement("button");
        deleteButton.type = "button";
        deleteButton.classList.add("entry-item__delete");
        deleteButton.textContent = "✕";
        deleteButton.setAttribute("aria-label", "Delete word");
        deleteButton.addEventListener("click", (event) => {
            event.stopPropagation();
            deleteEntry(entry.id);
        });

        const selectHandler = () => showEntryDetails(entry);
        item.addEventListener("click", selectHandler);
        item.addEventListener("keydown", (event) => {
            if (event.key === "Enter" || event.key === " ") {
                event.preventDefault();
                selectHandler();
            }
        });

        item.appendChild(text);
        item.appendChild(deleteButton);
        list.appendChild(item);
    });
}

function buildExerciseQueue(sessionWords) {
    // MC distractors come from the AI per-word (see fetchMcDistractorsForItem), so they
    // don't need other local words to exist. renderMcOptions reaches into
    // practiseState.entries only as a fallback pool for the rare case that AI generation fails.
    const queue = [];

    sessionWords.forEach((entry) => {
        const direction = Math.random() < 0.5 ? "en_da" : "da_en";
        queue.push({ entry, type: `mc_${direction}`, clozeData: null, mcData: null });
        queue.push({ entry, type: "cloze", clozeData: null, mcData: null });
    });

    return queue;
}

function showExercisePreparing(isPreparing) {
    const directionEl = document.getElementById("practiseExerciseDirection");
    const promptEl = document.getElementById("practiseExercisePrompt");
    const feedbackEl = document.getElementById("practiseExerciseFeedback");

    if (isPreparing) {
        // A session can end on a contextual-sentence (cloze) exercise, which leaves the
        // real #practiseExerciseInput node embedded inside this prompt element. Move it
        // back out before clearing the prompt below, or the next line destroys that input
        // outright — it's a static, one-of-a-kind element, so it would never come back
        // without a full page refresh.
        restoreWriteInputToRow();
        document.getElementById("practiseTypeWrite")?.classList.add("is-hidden");
        document.getElementById("practiseTypeMc")?.classList.add("is-hidden");
        document.getElementById("practiseExerciseNext")?.classList.add("is-hidden");
        if (directionEl) directionEl.textContent = "";
        if (promptEl) promptEl.textContent = "Preparing your session…";
        if (feedbackEl) feedbackEl.textContent = "";
        hideClozeWordBubbles();
    }
}

function shuffleArray(array) {
    const result = [...array];
    for (let i = result.length - 1; i > 0; i--) {
        const j = Math.floor(Math.random() * (i + 1));
        [result[i], result[j]] = [result[j], result[i]];
    }
    return result;
}

async function selectSessionWords(collectionId, collectionEntries) {
    try {
        const response = await fetch(`/collections/${collectionId}/session-words`);
        if (response.status === 401) {
            updateAuthState(false, null);
            return null;
        }
        if (response.ok) {
            const data = await response.json();
            const idOrder = Array.isArray(data.entry_ids) ? data.entry_ids : [];
            const byId = new Map(collectionEntries.map((entry) => [entry.id, entry]));
            const ordered = idOrder.map((id) => byId.get(id)).filter(Boolean);
            if (ordered.length > 0) {
                return ordered;
            }
        }
    } catch (err) {
        console.error("Failed to fetch session word selection:", err);
    }
    return shuffleArray(collectionEntries).slice(0, 6);
}

function notifySessionStarted(collectionId, sessionKey) {
    fetch(`/collections/${collectionId}/sessions/start`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ session_key: sessionKey }),
    }).catch((err) => console.error("Failed to record session start:", err));
}

async function startCollectionExercise() {
    const collection = collectionPractiseState.activeCollection;
    if (!collection) {
        return;
    }

    const collectionEntries = getCollectionEntries(collection.id);
    if (collectionEntries.length === 0) {
        return;
    }

    const saved = loadUnfinishedSession(collection.id);
    if (saved) {
        const shouldContinue = window.confirm(
            "You have an unfinished practice session for this collection. Continue where you left off?"
        );
        if (shouldContinue) {
            collectionPractiseState.queue = saved.queue;
            collectionPractiseState.index = saved.index;
            collectionPractiseState.correctCount = saved.correctCount || 0;
            collectionPractiseState.incorrectItems = saved.incorrectItems || [];
            collectionPractiseState.isRetryRound = !!saved.isRetryRound;
            collectionPractiseState.answered = false;
            collectionPractiseState.hintLevel = 0;
            collectionPractiseState.sessionWordCount = saved.sessionWordCount || saved.queue.length;
            collectionPractiseState.sessionKey = saved.sessionKey || generateSessionKey();

            document.getElementById("practiseCollectionsPage")?.classList.add("is-hidden");
            document.getElementById("practiseCollectionDetailPage")?.classList.add("is-hidden");
            document.getElementById("practiseExercisePage")?.classList.remove("is-hidden");
            document.getElementById("practiseExerciseBody")?.classList.remove("is-hidden");
            document.getElementById("practiseExerciseDone")?.classList.add("is-hidden");
            document.body.classList.add("exercise-active");

            renderCurrentExercise();
            return;
        }

        // Declined — the stale session is void, so drop it along with its progress bar.
        clearUnfinishedSession(collection.id);
        const progressFill = document.getElementById("practiseExerciseProgressFill");
        if (progressFill) {
            progressFill.style.width = "0%";
        }
    }

    const sessionEntries = await selectSessionWords(collection.id, collectionEntries);

    const queue = buildExerciseQueue(sessionEntries);
    collectionPractiseState.queue = queue;
    collectionPractiseState.index = 0;
    collectionPractiseState.answered = false;
    collectionPractiseState.correctCount = 0;
    collectionPractiseState.hintLevel = 0;
    collectionPractiseState.incorrectItems = [];
    collectionPractiseState.isRetryRound = false;
    collectionPractiseState.sessionWordCount = sessionEntries.length;
    collectionPractiseState.sessionKey = generateSessionKey();
    notifySessionStarted(collection.id, collectionPractiseState.sessionKey);

    document.getElementById("practiseCollectionsPage")?.classList.add("is-hidden");
    document.getElementById("practiseCollectionDetailPage")?.classList.add("is-hidden");
    document.getElementById("practiseExercisePage")?.classList.remove("is-hidden");
    document.getElementById("practiseExerciseBody")?.classList.remove("is-hidden");
    document.getElementById("practiseExerciseDone")?.classList.add("is-hidden");
    document.body.classList.add("exercise-active");

    showExercisePreparing(true);
    await prefetchSessionExercises(queue);

    if (collectionPractiseState.queue !== queue) {
        // Session was restarted or exited while prefetching; discard this batch.
        return;
    }

    renderCurrentExercise();
}

function exitExercise() {
    document.body.classList.remove("exercise-active");
    document.getElementById("practiseExercisePage")?.classList.add("is-hidden");
    document.getElementById("practiseCollectionDetailPage")?.classList.remove("is-hidden");
}

function requestExitExercise() {
    if (window.confirm("End this practice session? You'll be able to continue where you left off next time.")) {
        exitExercise();
    }
}

function setExerciseSection(section) {
    document.getElementById("practiseTypeWrite")?.classList.toggle("is-hidden", section !== "write");
    document.getElementById("practiseTypeMc")?.classList.toggle("is-hidden", section !== "mc");
}

function renderPromptWithAudio(promptEl, text, audioText) {
    if (!promptEl) {
        return;
    }
    promptEl.innerHTML = "";
    const textSpan = document.createElement("span");
    textSpan.textContent = text;
    promptEl.appendChild(textSpan);

    if (audioText) {
        const audioBtn = document.createElement("button");
        audioBtn.type = "button";
        audioBtn.className = "icon-button practise__prompt-audio";
        audioBtn.textContent = "🔊";
        audioBtn.title = "Play pronunciation";
        audioBtn.addEventListener("click", () => playTtsText(audioText, audioBtn));
        promptEl.appendChild(audioBtn);
    }
}

function setupWriteInput(placeholder, isCloze = false) {
    const inputEl = document.getElementById("practiseExerciseInput");
    const checkBtn = document.getElementById("practiseExerciseCheck");
    const hintBtn = document.getElementById("practiseExerciseHint");
    const hintText = document.getElementById("practiseExerciseHintText");
    const translateBtn = document.getElementById("practiseExerciseTranslateBtn");
    const translationText = document.getElementById("practiseExerciseTranslationText");
    if (inputEl) {
        inputEl.value = "";
        inputEl.placeholder = isCloze ? "" : placeholder;
        inputEl.removeAttribute("disabled");
        inputEl.focus();
    }
    checkBtn?.classList.remove("is-hidden");
    checkBtn?.removeAttribute("disabled");
    hintBtn?.classList.remove("is-hidden");
    hintBtn?.removeAttribute("disabled");
    if (hintText) {
        hintText.textContent = "";
        hintText.classList.add("practise__hint--hidden");
    }
    translateBtn?.classList.toggle("is-hidden", !isCloze);
    translateBtn?.removeAttribute("disabled");
    if (translationText) {
        translationText.textContent = "";
        translationText.classList.add("practise__hint--hidden");
    }
}

function renderMcOptions(item) {
    const container = document.getElementById("practiseMcOptions");
    if (!container) {
        return;
    }
    container.innerHTML = "";

    const { entry: targetEntry, type } = item;
    const isEnDa = type === "mc_en_da";
    const correctLabel = isEnDa
        ? toDisplayText(targetEntry.translation)
        : toDisplayText(targetEntry.text);

    let distractorLabels = [];
    if (item.mcData && Array.isArray(item.mcData.distractors)) {
        distractorLabels = item.mcData.distractors
            .map((d) => toDisplayText(isEnDa ? d.translation : d.text))
            .filter(Boolean);
    }

    // Fallback for when AI distractor generation failed: reuse other saved words.
    if (distractorLabels.length < 3) {
        const pool = practiseState.entries
            .filter((e) => e.id !== targetEntry.id)
            .map((e) => toDisplayText(isEnDa ? e.translation : e.text))
            .filter(Boolean);
        for (let i = pool.length - 1; i > 0; i--) {
            const j = Math.floor(Math.random() * (i + 1));
            [pool[i], pool[j]] = [pool[j], pool[i]];
        }
        distractorLabels = [...distractorLabels, ...pool];
    }

    distractorLabels = distractorLabels
        .filter((v) => v !== correctLabel)
        .filter((v, i, arr) => arr.indexOf(v) === i);

    const options = [
        { label: correctLabel, isCorrect: true },
        ...distractorLabels.slice(0, 3).map((label) => ({ label, isCorrect: false })),
    ];

    for (let i = options.length - 1; i > 0; i--) {
        const j = Math.floor(Math.random() * (i + 1));
        [options[i], options[j]] = [options[j], options[i]];
    }

    options.forEach((opt) => {
        const optionEl = document.createElement("div");
        optionEl.className = "practise__option";
        optionEl.setAttribute("role", "button");
        optionEl.tabIndex = 0;
        optionEl.dataset.correct = opt.isCorrect ? "1" : "0";

        const labelSpan = document.createElement("span");
        labelSpan.className = "practise__option-label";
        labelSpan.textContent = opt.label;
        optionEl.appendChild(labelSpan);

        const selectHandler = () => handleMcSelection(optionEl, opt.isCorrect, container);
        optionEl.addEventListener("click", selectHandler);
        optionEl.addEventListener("keydown", (event) => {
            if (event.key === "Enter" || event.key === " ") {
                event.preventDefault();
                selectHandler();
            }
        });

        if (isEnDa) {
            const audioBtn = document.createElement("button");
            audioBtn.type = "button";
            audioBtn.className = "icon-button practise__option-audio";
            audioBtn.textContent = "🔊";
            audioBtn.title = "Play pronunciation";
            audioBtn.addEventListener("click", (event) => {
                event.stopPropagation();
                playTtsText(opt.label, audioBtn);
            });
            optionEl.appendChild(audioBtn);
        }

        container.appendChild(optionEl);
    });
}

function handleMcSelection(btn, isCorrect, container) {
    if (collectionPractiseState.answered) {
        return;
    }
    collectionPractiseState.answered = true;

    const feedbackEl = document.getElementById("practiseExerciseFeedback");
    const nextBtn = document.getElementById("practiseExerciseNext");

    container.querySelectorAll(".practise__option").forEach((el) =>
        el.setAttribute("disabled", "true")
    );
    container.querySelectorAll(".practise__option[data-correct='1']").forEach((el) =>
        el.classList.add("practise__option--correct")
    );

    if (isCorrect) {
        collectionPractiseState.correctCount++;
        if (feedbackEl) {
            feedbackEl.textContent = "Correct!";
            feedbackEl.style.color = "#195e5b";
        }
    } else {
        btn.classList.add("practise__option--incorrect");
        if (feedbackEl) {
            feedbackEl.textContent = "Not correct. The correct answer is highlighted.";
            feedbackEl.style.color = "#731f23";
        }
        if (!collectionPractiseState.isRetryRound) {
            const missed = collectionPractiseState.queue[collectionPractiseState.index];
            if (missed) collectionPractiseState.incorrectItems.push({ ...missed, clozeData: missed.clozeData });
        }
    }

    nextBtn?.classList.remove("is-hidden");

    const item = collectionPractiseState.queue[collectionPractiseState.index];
    if (item) {
        renderMcWordBubbles(item);
    }

    const attemptScore = isCorrect ? 1 : 4;
    logExerciseCompletion(item?.type || "mc", attemptScore, item?.entry?.id, collectionPractiseState.sessionKey)
        .then((logged) => {
            if (logged && item) {
                incrementEntryExerciseCount(item.entry.id);
            }
        })
        .catch(console.error);
}

function renderMcWordBubbles(item) {
    const bar = document.getElementById("practiseExerciseWordBar");
    const chips = document.getElementById("practiseExerciseWordChips");
    if (!bar || !chips) {
        return;
    }

    const distractors = Array.isArray(item.mcData?.distractors) ? item.mcData.distractors : [];
    const words = distractors
        .map((d) => toDisplayText(d.translation || "").trim())
        .filter(Boolean)
        .filter((v, i, arr) => arr.indexOf(v) === i);

    if (words.length === 0) {
        hideClozeWordBubbles();
        return;
    }

    chips.innerHTML = "";
    words.forEach((text) => {
        const chip = document.createElement("button");
        chip.type = "button";
        chip.className = "practise__word";
        chip.textContent = text;
        chip.addEventListener("click", () => {
            openCaptureModal(collectionPractiseState.activeCollection?.id, text);
        });
        chips.appendChild(chip);
    });

    bar.classList.remove("is-hidden");
}

async function fetchClozeForItem(item, attempts = 3) {
    for (let attempt = 1; attempt <= attempts; attempt++) {
        try {
            const response = await fetch("/practise/cloze", {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({ entry_id: item.entry.id }),
            });
            if (response.status === 401) {
                updateAuthState(false, null);
                return;
            }
            if (!response.ok) {
                continue;
            }
            const data = await response.json();
            if (!data.prompt) {
                continue;
            }
            item.clozeData = {
                prompt: data.prompt || "",
                answer: toDisplayText(data.answer || item.entry.translation || ""),
                hintEn: toDisplayText(data.hint_en || item.entry.text || ""),
                translation: toDisplayText(data.translation || ""),
            };
            return;
        } catch (err) {
            console.error("Failed to fetch cloze:", err);
        }
    }
}

async function fetchMcDistractorsForItem(item) {
    try {
        const response = await fetch("/practise/mc-distractors", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ entry_id: item.entry.id }),
        });
        if (response.status === 401) {
            updateAuthState(false, null);
            return;
        }
        if (!response.ok) {
            return;
        }
        const data = await response.json();
        const distractors = Array.isArray(data.distractors) ? data.distractors : [];
        if (distractors.length >= 3) {
            item.mcData = { distractors };
        }
    } catch (err) {
        console.error("Failed to fetch MC distractors:", err);
    }
}

function prefetchSessionExercises(queue) {
    return Promise.all(
        queue.map((item) => {
            if (item.type === "cloze") {
                return fetchClozeForItem(item);
            }
            if (item.type === "mc_en_da" || item.type === "mc_da_en") {
                return fetchMcDistractorsForItem(item);
            }
            return Promise.resolve();
        })
    );
}

async function renderCurrentExercise() {
    // If Next/Enter gets pressed twice in quick succession (double-click, mashing Enter),
    // two overlapping calls could both be mid-render at once. The shared #practiseExerciseInput
    // node gets moved into the cloze sentence span and back out again; if a stale call's
    // "await fetchClozeForItem" resolves after a newer call has already moved that input
    // into the live prompt element, the stale call's renderClozePrompt would clear the
    // prompt via innerHTML="" while the actual <input> is sitting inside it — destroying
    // the node outright (document.getElementById would return null from then on, i.e. the
    // field "disappears" until a page refresh recreates the DOM). This token makes any
    // stale continuation bail out instead of touching the DOM.
    const myRenderToken = ++collectionPractiseState.renderToken;
    collectionPractiseState.advancing = false;

    const item = collectionPractiseState.queue[collectionPractiseState.index];
    if (!item) {
        return;
    }
    const { entry, type } = item;
    const total = collectionPractiseState.queue.length;
    const current = collectionPractiseState.index + 1;

    const progressEl = document.getElementById("practiseExerciseProgress");
    const progressFill = document.getElementById("practiseExerciseProgressFill");
    const directionEl = document.getElementById("practiseExerciseDirection");
    const promptEl = document.getElementById("practiseExercisePrompt");
    const feedbackEl = document.getElementById("practiseExerciseFeedback");
    const nextBtn = document.getElementById("practiseExerciseNext");

    if (progressEl) {
        const prefix = collectionPractiseState.isRetryRound ? "Review " : "";
        progressEl.textContent = `${prefix}${current} / ${total}`;
    }
    if (progressFill) {
        progressFill.style.width = `${Math.round(((current - 1) / total) * 100)}%`;
    }
    if (feedbackEl) {
        feedbackEl.textContent = "";
        feedbackEl.style.color = "";
    }
    nextBtn?.classList.add("is-hidden");
    collectionPractiseState.answered = false;
    collectionPractiseState.hintLevel = 0;

    // The write-answer input can be living inline inside a previous cloze sentence;
    // pull it back out before any prompt content gets overwritten below.
    restoreWriteInputToRow();
    hideClozeWordBubbles();
    saveUnfinishedSession();

    if (type === "write_da_en") {
        setExerciseSection("write");
        if (directionEl) directionEl.textContent = "What does this mean in English?";
        if (promptEl) promptEl.textContent = `🇩🇰 ${entry.translation}`;
        setupWriteInput("Type the English meaning");
    } else if (type === "write_en_da") {
        setExerciseSection("write");
        if (directionEl) directionEl.textContent = "How do you say this in Danish?";
        if (promptEl) promptEl.textContent = entry.text;
        setupWriteInput("🇩🇰 Type the Danish translation");
    } else if (type === "mc_da_en") {
        setExerciseSection("mc");
        if (directionEl) directionEl.textContent = "What does this mean in English?";
        renderPromptWithAudio(promptEl, `🇩🇰 ${entry.translation}`, entry.translation);
        renderMcOptions(item);
    } else if (type === "mc_en_da") {
        setExerciseSection("mc");
        if (directionEl) directionEl.textContent = "How do you say this in Danish?";
        if (promptEl) promptEl.textContent = entry.text;
        renderMcOptions(item);
    } else if (type === "cloze") {
        setExerciseSection("write");
        if (directionEl) directionEl.textContent = "Fill in the missing Danish word.";
        setupWriteInput("", true);
        document.getElementById("practiseExerciseCheck")?.setAttribute("disabled", "true");

        if (!item.clozeData || !item.clozeData.prompt) {
            if (promptEl) promptEl.textContent = "Loading sentence…";
            await fetchClozeForItem(item);
        }

        if (myRenderToken !== collectionPractiseState.renderToken) {
            // A newer render started while we were awaiting the sentence fetch — this
            // call's item/DOM context is stale, so stop here rather than clobbering
            // whatever the newer render already put on screen.
            return;
        }

        if (item.clozeData && item.clozeData.prompt) {
            renderClozePrompt(promptEl, item.clozeData);
            document.getElementById("practiseExerciseCheck")?.removeAttribute("disabled");
            document.getElementById("practiseExerciseInput")?.focus();
        } else {
            // Sentence generation failed even after retries — fall back to a plain
            // translation exercise so the user always has a text field to answer in.
            restoreWriteInputToRow();
            if (directionEl) directionEl.textContent = "How do you say this in Danish?";
            if (promptEl) promptEl.textContent = entry.text;
            setupWriteInput("🇩🇰 Type the Danish translation");
        }
    }
}

function restoreWriteInputToRow() {
    const inputEl = document.getElementById("practiseExerciseInput");
    const row = document.querySelector("#practiseTypeWrite .practise__input-row");
    if (inputEl && row && inputEl.parentElement !== row) {
        row.insertBefore(inputEl, row.firstChild);
    }
    inputEl?.classList.remove("practise__cloze-input");
}

function renderClozePrompt(promptEl, clozeData) {
    if (!promptEl) {
        return;
    }
    const prompt = clozeData.prompt || "";
    const marker = "_____";
    const markerIndex = prompt.indexOf(marker);
    const before = markerIndex >= 0 ? prompt.slice(0, markerIndex) : prompt;
    const after = markerIndex >= 0 ? prompt.slice(markerIndex + marker.length) : "";

    promptEl.innerHTML = "";

    const sentenceSpan = document.createElement("span");
    sentenceSpan.className = "practise__cloze-sentence";
    sentenceSpan.appendChild(document.createTextNode(before));

    const inputEl = document.getElementById("practiseExerciseInput");
    if (inputEl) {
        inputEl.classList.add("practise__cloze-input");
        sentenceSpan.appendChild(inputEl);
    }

    sentenceSpan.appendChild(document.createTextNode(after));
    promptEl.appendChild(sentenceSpan);

    const audioBtn = document.createElement("button");
    audioBtn.type = "button";
    audioBtn.className = "icon-button practise__prompt-audio";
    audioBtn.textContent = "🔊";
    audioBtn.title = "Listen to the whole sentence";
    const fullSentence = `${before}${clozeData.answer || ""}${after}`;
    audioBtn.addEventListener("click", () => playTtsText(fullSentence, audioBtn));
    promptEl.appendChild(audioBtn);
}

function hideClozeWordBubbles() {
    const bar = document.getElementById("practiseExerciseWordBar");
    const chips = document.getElementById("practiseExerciseWordChips");
    bar?.classList.add("is-hidden");
    if (chips) {
        chips.innerHTML = "";
    }
}

function renderClozeWordBubbles(clozeData) {
    const bar = document.getElementById("practiseExerciseWordBar");
    const chips = document.getElementById("practiseExerciseWordChips");
    if (!bar || !chips) {
        return;
    }

    const before = clozeData.prompt?.split("_____")[0] || "";
    const after = clozeData.prompt?.split("_____")[1] || "";
    const sentence = `${before}${clozeData.answer || ""}${after}`;
    const phrases = extractNotablePhrases(sentence, clozeData.answer || "");

    if (phrases.length === 0) {
        hideClozeWordBubbles();
        return;
    }

    chips.innerHTML = "";
    phrases.forEach((text) => {
        const chip = document.createElement("button");
        chip.type = "button";
        chip.className = "practise__word";
        chip.textContent = text;
        chip.addEventListener("click", () => {
            openCaptureModal(collectionPractiseState.activeCollection?.id, text);
        });
        chips.appendChild(chip);
    });

    bar.classList.remove("is-hidden");
}

function showExerciseTranslation() {
    const item = collectionPractiseState.queue[collectionPractiseState.index];
    const translateBtn = document.getElementById("practiseExerciseTranslateBtn");
    const translationText = document.getElementById("practiseExerciseTranslationText");
    if (!item || item.type !== "cloze" || !translationText) {
        return;
    }
    translationText.textContent = item.clozeData?.translation || "Translation unavailable.";
    translationText.classList.remove("practise__hint--hidden");
}

function showExerciseHint() {
    const item = collectionPractiseState.queue[collectionPractiseState.index];
    if (!item || collectionPractiseState.answered) {
        return;
    }

    const hintText = document.getElementById("practiseExerciseHintText");
    const hintBtn = document.getElementById("practiseExerciseHint");
    const { entry, type } = item;

    let expected;
    if (type === "cloze") {
        expected = toDisplayText(item.clozeData?.answer || entry.translation);
    } else if (type === "write_da_en") {
        expected = toDisplayText(entry.text);
    } else {
        expected = toDisplayText(entry.translation);
    }

    collectionPractiseState.hintLevel += 1;
    const level = collectionPractiseState.hintLevel;
    const hint = expected.slice(0, level) + "_".repeat(Math.max(0, expected.length - level));

    if (hintText) {
        hintText.textContent = hint;
        hintText.classList.remove("practise__hint--hidden");
    }
    if (level >= expected.length) {
        hintBtn?.setAttribute("disabled", "true");
    }
}

async function checkExerciseWriteAnswer() {
    if (collectionPractiseState.answered) {
        return;
    }
    // While a cloze sentence is still loading, the Check button is disabled — but the
    // input's Enter-key handler used to bypass that, letting a premature Enter press lock
    // in an answer before the sentence (and its embedded input) had finished rendering.
    if (document.getElementById("practiseExerciseCheck")?.disabled) {
        return;
    }
    const item = collectionPractiseState.queue[collectionPractiseState.index];
    if (!item) {
        return;
    }
    const { entry, type } = item;

    const inputEl = document.getElementById("practiseExerciseInput");
    const feedbackEl = document.getElementById("practiseExerciseFeedback");
    const nextBtn = document.getElementById("practiseExerciseNext");
    const checkBtn = document.getElementById("practiseExerciseCheck");
    const hintBtn = document.getElementById("practiseExerciseHint");

    const userAnswerRaw = toDisplayText(inputEl?.value || "");
    const userAnswer = userAnswerRaw.toLowerCase().trim();

    let correctAnswer;
    if (type === "cloze") {
        correctAnswer = toDisplayText(item.clozeData?.answer || entry.translation);
    } else if (type === "write_da_en") {
        correctAnswer = toDisplayText(entry.text);
    } else {
        correctAnswer = toDisplayText(entry.translation);
    }
    const expected = correctAnswer.toLowerCase().trim();

    const exact = userAnswer === expected;
    const close = !exact && expected.length >= 4 && levenshteinDistance(userAnswer, expected) <= 1;
    const correct = exact || close;

    collectionPractiseState.answered = true;
    if (correct) {
        collectionPractiseState.correctCount++;
    } else if (!collectionPractiseState.isRetryRound) {
        const missed = collectionPractiseState.queue[collectionPractiseState.index];
        if (missed) collectionPractiseState.incorrectItems.push({ ...missed, clozeData: missed.clozeData });
    }

    if (feedbackEl) {
        if (exact) {
            feedbackEl.textContent = "Correct!";
            feedbackEl.style.color = "#195e5b";
        } else if (close) {
            feedbackEl.textContent = `Almost correct. You wrote "${userAnswerRaw}". The correct spelling is: ${correctAnswer}`;
            feedbackEl.style.color = "#c2410c";
        } else {
            feedbackEl.textContent = `Not correct. The answer is: ${correctAnswer}`;
            feedbackEl.style.color = "#731f23";
        }
    }

    inputEl?.setAttribute("disabled", "true");
    if (type === "cloze") {
        // Once a contextual sentence is checked, Check/Hint/Get translation no longer do
        // anything useful — remove them entirely rather than just graying them out.
        checkBtn?.classList.add("is-hidden");
        hintBtn?.classList.add("is-hidden");
        document.getElementById("practiseExerciseTranslateBtn")?.classList.add("is-hidden");
    } else {
        checkBtn?.setAttribute("disabled", "true");
        hintBtn?.setAttribute("disabled", "true");
    }
    nextBtn?.classList.remove("is-hidden");

    if (type === "cloze" && item.clozeData) {
        showExerciseTranslation();
        renderClozeWordBubbles(item.clozeData);
    }

    const attemptScore = correct ? 1 : 4;
    try {
        const logged = await logExerciseCompletion(type, attemptScore, entry.id, collectionPractiseState.sessionKey);
        if (logged) {
            incrementEntryExerciseCount(entry.id);
        }
    } catch (err) {
        console.error("Error logging exercise:", err);
    }
}

function nextExercise() {
    // Guards against a double-click on Next (or a click immediately followed by an Enter
    // keypress) firing this twice before the UI catches up — that would silently skip an
    // extra exercise and could kick off two overlapping renderCurrentExercise() calls.
    if (collectionPractiseState.advancing) {
        return;
    }
    collectionPractiseState.advancing = true;
    collectionPractiseState.index++;
    if (collectionPractiseState.index >= collectionPractiseState.queue.length) {
        if (!collectionPractiseState.isRetryRound && collectionPractiseState.incorrectItems.length > 0) {
            collectionPractiseState.isRetryRound = true;
            collectionPractiseState.queue = collectionPractiseState.incorrectItems;
            collectionPractiseState.incorrectItems = [];
            collectionPractiseState.index = 0;
            renderCurrentExercise();
        } else {
            showExerciseDone();
        }
        return;
    }
    renderCurrentExercise();
}

function practiseSessionStorageKey(collectionId) {
    return `practiseUnfinishedSession_${collectionId}`;
}

function saveUnfinishedSession() {
    const collection = collectionPractiseState.activeCollection;
    if (!collection || !collectionPractiseState.queue.length) {
        return;
    }
    if (collectionPractiseState.index >= collectionPractiseState.queue.length) {
        return;
    }
    try {
        localStorage.setItem(
            practiseSessionStorageKey(collection.id),
            JSON.stringify({
                queue: collectionPractiseState.queue,
                index: collectionPractiseState.index,
                correctCount: collectionPractiseState.correctCount,
                incorrectItems: collectionPractiseState.incorrectItems,
                isRetryRound: collectionPractiseState.isRetryRound,
                sessionWordCount: collectionPractiseState.sessionWordCount,
                sessionKey: collectionPractiseState.sessionKey,
            })
        );
    } catch (err) {
        console.error("Failed to save unfinished session:", err);
    }
}

function loadUnfinishedSession(collectionId) {
    try {
        const raw = localStorage.getItem(practiseSessionStorageKey(collectionId));
        if (!raw) {
            return null;
        }
        const data = JSON.parse(raw);
        if (!data || !Array.isArray(data.queue) || data.queue.length === 0) {
            return null;
        }
        if (typeof data.index !== "number" || data.index >= data.queue.length) {
            return null;
        }
        return data;
    } catch (err) {
        console.error("Failed to load unfinished session:", err);
        return null;
    }
}

function clearUnfinishedSession(collectionId) {
    try {
        localStorage.removeItem(practiseSessionStorageKey(collectionId));
    } catch (err) {
        console.error("Failed to clear unfinished session:", err);
    }
}

async function showExerciseDone() {
    clearUnfinishedSession(collectionPractiseState.activeCollection?.id);
    document.getElementById("practiseExerciseBody")?.classList.add("is-hidden");

    const progressFill = document.getElementById("practiseExerciseProgressFill");
    if (progressFill) progressFill.style.width = "100%";
    const progressEl = document.getElementById("practiseExerciseProgress");
    if (progressEl) progressEl.textContent = "";

    const doneEl = document.getElementById("practiseExerciseDone");
    if (doneEl) {
        doneEl.classList.remove("is-hidden");
        const wordCount = collectionPractiseState.sessionWordCount;
        const doneText = doneEl.querySelector(".practise__done-text");
        if (doneText) {
            doneText.textContent = `Congrats! You studied ${wordCount} word${wordCount === 1 ? "" : "s"}.`;
        }
    }

    const collection = collectionPractiseState.activeCollection;
    if (collection) {
        try {
            await fetch(`/collections/${collection.id}/sessions`, {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({ session_key: collectionPractiseState.sessionKey }),
            });
        } catch (err) {
            console.error("Failed to record session:", err);
        }
        try {
            const resp = await fetch(`/collections/${collection.id}/stats`);
            if (resp.ok) {
                renderMasterySection(await resp.json());
            }
        } catch (err) {
            console.error("Failed to refresh collection stats:", err);
        }
    }

    await fetchCollections();
    renderPractiseCollections();
    fetchEntries();
}

// ── End collection-based practice ─────────────────────────────────────────

function switchView(view) {
    if (!authState.authenticated && view !== "auth") {
        view = "auth";
    }

    const pages = document.querySelectorAll(".page");
    const tabs = document.querySelectorAll(".tab");

    pages.forEach((page) => {
        const isActive = page.id === `${view}View`;
        page.classList.toggle("page--active", isActive);
    });

    tabs.forEach((tab) => {
        const isActive = tab.dataset.view === view && authState.authenticated;
        tab.classList.toggle("tab--active", isActive);
    });

    if (view === "progress" && authState.authenticated) {
        renderProgress();
        fetchProgress();
        fetchAchievementsHistory();
        fetchAchievementsTimeline();
    }
    if (view === "practise" && authState.authenticated) {
        showPractiseCollections();
    }
    if (view === "goals" && authState.authenticated) {
        fetchGoals();
    }
}

function updateAuthState(authenticated, username) {
    authState.authenticated = Boolean(authenticated);
    authState.username = authenticated ? username : null;

    const greeting = document.getElementById("userGreeting");
    const logoutButton = document.getElementById("logoutButton");
    const tabBar = document.getElementById("tabBar");

    if (authState.authenticated) {
        if (greeting) {
            greeting.textContent = `Hello, ${authState.username}`;
        }
        logoutButton?.classList.remove("link-button--hidden");
        tabBar?.classList.remove("tab-bar--hidden");
        switchView("goals");
        fetchEntries();
        fetchCollections().then(() => renderPractiseCollections());
        fetchProgress();
        fetchGoals(true);
        fetchAchievementsHistory();
        fetchAchievementsTimeline();
    } else {
        if (greeting) {
            greeting.textContent = "";
        }
        logoutButton?.classList.add("link-button--hidden");
        tabBar?.classList.add("tab-bar--hidden");
        document.body.classList.remove("exercise-active");
        clearEntriesList("Sign in to see your saved words.");
        resetPractiseState("Sign in to start practising.");
        resetProgressState("Sign in to see your progress.");
        goalsState.state = null;
        goalsState.goals = [];
        goalsState.catalog = [];
        goalsState.setupSelections = {};
        goalsState.loaded = false;
        renderGoalsPage();
        achievementsState.weeks = [];
        achievementsState.summary = null;
        achievementsState.loaded = false;
        achievementsState.timeline = [];
        renderAchievementsGrid();
        renderAchievementsMasteredStat();
        renderAchievementsTimelineChart([]);
        collectionState.collections = [];
        collectionState.loaded = false;
        collectionPractiseState.activeCollection = null;
        collectionPractiseState.queue = [];
        showPractiseCollections();
        prefillSavedCredentials();
        switchView("auth");
    }
}

function showEntryDetails(entry) {
    const modal = document.getElementById("entryModal");
    const danishLine = document.getElementById("entryModalDanish");
    const englishLine = document.getElementById("entryModalEnglish");
    const pronounceButton = document.getElementById("entryModalPronounceButton");
    const exampleButton = document.getElementById("entryModalExampleButton");

    if (
        !modal ||
        !danishLine ||
        !englishLine ||
        !exampleButton ||
        !pronounceButton ||
        !entry
    ) {
        return;
    }

    entryModalState.entryId = entry.id;
    entryModalState.entryText = toDisplayText(entry.translation || entry.text);
    entryModalState.example = entry.example || null;
    entryModalState.examples = Array.isArray(entry.examples) ? entry.examples.map((ex) => ({
        danish: toDisplayText(ex.danish),
        english: toDisplayText(ex.english),
    })) : (entry.example ? [entry.example] : []);

    const danishWord = toDisplayText(entry.translation);
    danishLine.innerHTML = danishWord
        ? `🇩🇰 <strong>${escapeHtml(danishWord)}</strong>`
        : "🇩🇰 No Danish text yet";
    englishLine.textContent = toDisplayText(entry.text) || "No English text yet";
    pronounceButton.dataset.entryId = entry.id;
    pronounceButton.classList.toggle("is-hidden", !entry.translation);

    renderEntryExamples(entryModalState.examples);
    exampleButton.removeAttribute("disabled");

    modal.classList.remove("modal--hidden");
}

function renderEntryExamples(examples) {
    const list = document.getElementById("entryModalExamples");
    const exampleButton = document.getElementById("entryModalExampleButton");
    const addButton = document.getElementById("entryModalExampleAddButton");
    if (!list || !exampleButton || !addButton) {
        return;
    }

    list.innerHTML = "";

    const normalized = Array.isArray(examples)
        ? examples
              .map((ex) => ({
                  danish: toDisplayText(ex.danish),
                  english: toDisplayText(ex.english),
              }))
              .filter((ex) => ex.danish || ex.english)
        : [];

    if (normalized.length === 0) {
        list.innerHTML = '<p class="modal__example-empty">No examples yet.</p>';
        exampleButton.classList.remove("is-hidden");
        addButton.classList.add("is-hidden");
        return;
    }

    normalized.forEach((ex, index) => {
        const item = document.createElement("div");
        item.className = "modal__example-item";

        const head = document.createElement("div");
        head.className = "modal__example-head modal__example-actions-row";

        const pronounce = document.createElement("button");
        pronounce.type = "button";
        pronounce.className = "icon-button modal__audio";
        pronounce.textContent = "🔊";
        pronounce.title = "Play pronunciation";
        pronounce.addEventListener("click", () => {
            playPronunciation(entryModalState.entryId, "example", index);
        });
        pronounce.disabled = !ex.danish;
        pronounce.classList.toggle("is-hidden", !ex.danish);

        const danish = document.createElement("p");
        danish.className = "modal__example-text modal__example-text--danish";
        danish.innerHTML = highlightTarget(formatDanishText(ex.danish), entryModalState.entryText);

        const deleteButton = document.createElement("button");
        deleteButton.type = "button";
        deleteButton.className = "modal__trash";
        deleteButton.title = "Delete example";
        deleteButton.textContent = "✕";
        deleteButton.addEventListener("click", () => deleteEntryExample(index));

        head.appendChild(pronounce);
        head.appendChild(danish);
        head.appendChild(deleteButton);

        const english = document.createElement("p");
        english.className = "modal__example-text modal__example-text--small";
        english.textContent = ex.english || "";

        item.appendChild(head);
        item.appendChild(english);

        const suggestions = extractNotablePhrases(ex.danish || "", entryModalState.entryText || "");
        if (suggestions.length > 0) {
            const wordbar = document.createElement("div");
            wordbar.className = "modal__wordbar";

            const label = document.createElement("p");
            label.className = "modal__wordbar-label";
            label.textContent = "Tap to save:";

            const chips = document.createElement("div");
            chips.className = "modal__wordchips";

            suggestions.forEach((text) => {
                const chip = document.createElement("button");
                chip.type = "button";
                chip.className = "practise__word";
                chip.textContent = text;
                chip.addEventListener("click", () => {
                    openCaptureModal(null, text);
                });
                chips.appendChild(chip);
            });

            wordbar.appendChild(label);
            wordbar.appendChild(chips);
            item.appendChild(wordbar);
        }

        list.appendChild(item);
    });

    exampleButton.classList.add("is-hidden");
    addButton.classList.remove("is-hidden");
}

async function showEntryExample(forceRefresh = false, append = false) {
    const exampleButton = document.getElementById("entryModalExampleButton");
    const addButton = document.getElementById("entryModalExampleAddButton");
    const list = document.getElementById("entryModalExamples");
    if (!exampleButton || !addButton || !list || !entryModalState.entryId) {
        return;
    }

    if (!exampleButton.classList.contains("is-hidden")) {
        exampleButton.setAttribute("disabled", "true");
        exampleButton.textContent = "Generating…";
    }
    addButton?.setAttribute("disabled", "true");
    list.innerHTML = '<p class="modal__example-empty">Working on a Danish example…</p>';

    try {
        const params = [];
        if (forceRefresh) {
            params.push("force=1");
        }
        if (append) {
            params.push("append=1");
        }
        const suffix = params.length ? `?${params.join("&")}` : "";
        const response = await fetch(`/entries/${entryModalState.entryId}/example${suffix}`, {
            method: "POST",
            headers: {
                "Content-Type": "application/json",
            },
        });

        if (response.status === 401) {
            updateAuthState(false, null);
            list.innerHTML = '<p class="modal__example-empty">Please log in again to view examples.</p>';
            return;
        }

        const data = await response.json();
        if (!response.ok) {
            list.innerHTML = `<p class="modal__example-empty">${escapeHtml(
                data.error || "Could not load an example."
            )}</p>`;
            return;
        }

        let examples = (data.examples || []).map((ex) => ({
            danish: toDisplayText(ex.danish),
            english: toDisplayText(ex.english),
        }));
        if ((!examples || examples.length === 0) && data.example) {
            examples = [
                {
                    danish: toDisplayText(data.example.danish),
                    english: toDisplayText(data.example.english),
                },
            ];
        }
        entryModalState.examples = examples;
        entryModalState.example = examples[0] || null;
        renderEntryExamples(entryModalState.examples);
        fetchEntries();
    } catch (error) {
        console.error("Error fetching example:", error);
        list.innerHTML = '<p class="modal__example-empty">Unable to load an example right now.</p>';
    } finally {
        renderEntryExamples(entryModalState.examples);
        exampleButton.removeAttribute("disabled");
        exampleButton.textContent = "Generate example";
        addButton?.removeAttribute("disabled");
    }
}

async function deleteEntryExample(index) {
    if (entryModalState.entryId == null) {
        return;
    }
    const list = document.getElementById("entryModalExamples");
    if (list) {
        list.innerHTML = '<p class="modal__example-empty">Removing…</p>';
    }
    try {
        const response = await fetch(`/entries/${entryModalState.entryId}/examples/${index}`, {
            method: "DELETE",
            headers: { "Content-Type": "application/json" },
        });

        if (response.status === 401) {
            updateAuthState(false, null);
            return;
        }

        const data = await response.json();
        if (!response.ok || data.status !== "success") {
            throw new Error(data.error || "Failed to delete example.");
        }

        const updated = (data.examples || []).map((ex) => ({
            danish: toDisplayText(ex.danish),
            english: toDisplayText(ex.english),
        }));
        entryModalState.examples = updated;
        renderEntryExamples(updated);
        fetchEntries();
    } catch (error) {
        console.error("Error deleting example:", error);
        if (list) {
            list.innerHTML = '<p class="modal__example-empty">Could not delete example.</p>';
        }
    }
}

async function playTtsText(text, button = null) {
    const value = toDisplayText(text || "");
    if (!value) {
        return;
    }
    button?.setAttribute("disabled", "true");
    try {
        const resp = await fetch("/tts", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ text: value }),
        });
        if (!resp.ok) return;
        const blob = await resp.blob();
        const audio = new Audio(URL.createObjectURL(blob));
        audio.play().catch((err) => console.error("Audio playback failed:", err));
    } catch (err) {
        console.error("TTS failed:", err);
    } finally {
        button?.removeAttribute("disabled");
    }
}

async function playPronunciation(entryId, kind = "word", exampleIndex = 0) {
    const button =
        kind === "example"
            ? null
            : document.getElementById("entryModalPronounceButton");

    if (!entryId) {
        return;
    }

    button?.setAttribute("disabled", "true");
    try {
        const params = [];
        if (kind === "example") {
            params.push("kind=example");
            params.push(`index=${exampleIndex}`);
        }
        const suffix = params.length ? `?${params.join("&")}` : "";
        const response = await fetch(`/entries/${entryId}/pronunciation${suffix}`);

        if (response.status === 401) {
            updateAuthState(false, null);
            return;
        }

        if (!response.ok) {
            console.error("Pronunciation fetch failed");
            return;
        }

        const blob = await response.blob();
        const audioUrl = URL.createObjectURL(blob);
        const audio = new Audio(audioUrl);
        audio.play().catch((err) => console.error("Audio playback failed", err));
    } catch (error) {
        console.error("Error playing pronunciation:", error);
    } finally {
        button?.removeAttribute("disabled");
    }
}

function hideEntryModal() {
    const modal = document.getElementById("entryModal");
    if (modal) {
        modal.classList.add("modal--hidden");
    }
}

function saveDeviceCredentials(username, password) {
    try {
        localStorage.setItem(
            SAVED_CREDENTIALS_KEY,
            JSON.stringify({ username, password })
        );
    } catch (error) {
        console.warn("Unable to persist credentials on this device.", error);
    }
}

function loadDeviceCredentials() {
    try {
        const raw = localStorage.getItem(SAVED_CREDENTIALS_KEY);
        if (!raw) {
            return null;
        }
        const parsed = JSON.parse(raw);
        const username = (parsed?.username || "").toString().trim();
        const password = (parsed?.password || "").toString().trim();
        if (!username || !password) {
            return null;
        }
        return { username, password };
    } catch (error) {
        console.warn("Unable to read saved credentials from this device.", error);
        return null;
    }
}

function clearDeviceCredentials() {
    try {
        localStorage.removeItem(SAVED_CREDENTIALS_KEY);
    } catch (error) {
        console.warn("Unable to clear saved credentials on this device.", error);
    }
}

function prefillSavedCredentials() {
    const loginUsername = document.getElementById("loginUsername");
    const loginPassword = document.getElementById("loginPassword");
    const savedCredentials = loadDeviceCredentials();
    const username = savedCredentials?.username || "";
    const password = savedCredentials?.password || "";

    if (loginUsername) {
        loginUsername.value = username;
    }
    if (loginPassword) {
        loginPassword.value = password;
    }
}

async function loginWithCredentials(username, password, options = {}) {
    const { silent = false } = options;
    const status = document.getElementById("loginStatus");

    if (!username || !password) {
        if (!silent) {
            showStatus(status, "Please enter username and password.");
        }
        return false;
    }

    try {
        const response = await fetch("/login", {
            method: "POST",
            headers: {
                "Content-Type": "application/json",
            },
            body: JSON.stringify({ username, password }),
        });

        const data = await response.json();
        if (!response.ok) {
            if (!silent) {
                showStatus(status, data.error || "Login failed.");
            }
            return false;
        }

        saveDeviceCredentials(username, password);
        if (!silent) {
            showStatus(status, "Welcome back!", false);
        }
        const passwordField = document.getElementById("loginPassword");
        if (passwordField) {
            passwordField.value = password;
        }
        updateAuthState(true, data.username);
        return true;
    } catch (error) {
        console.error("Error logging in:", error);
        if (!silent) {
            showStatus(status, "Unable to log in right now.");
        }
        return false;
    }
}

async function loginUser() {
    const username = document.getElementById("loginUsername")?.value.trim() ?? "";
    const password = document.getElementById("loginPassword")?.value.trim() ?? "";
    const status = document.getElementById("loginStatus");

    showStatus(status, "");
    await loginWithCredentials(username, password);
}

async function registerUser() {
    const username = document.getElementById("registerUsername")?.value.trim() ?? "";
    const password = document.getElementById("registerPassword")?.value.trim() ?? "";
    const status = document.getElementById("registerStatus");

    showStatus(status, "");

    if (!username || !password) {
        showStatus(status, "Choose a username and password.");
        return;
    }

    try {
        const response = await fetch("/register", {
            method: "POST",
            headers: {
                "Content-Type": "application/json",
            },
            body: JSON.stringify({ username, password }),
        });

        const data = await response.json();
        if (!response.ok) {
            showStatus(status, data.error || "Registration failed.");
            return;
        }

        saveDeviceCredentials(username, password);
        showStatus(status, "Account created! You're in.", false);
        const passwordField = document.getElementById("registerPassword");
        if (passwordField) {
            passwordField.value = "";
        }
        updateAuthState(true, data.username);
    } catch (error) {
        console.error("Error registering:", error);
        showStatus(status, "Unable to register right now.");
    }
}

async function logoutUser() {
    try {
        const response = await fetch("/logout", {
            method: "POST",
            headers: {
                "Content-Type": "application/json",
            },
        });

        if (response.status !== 200 && response.status !== 401) {
            console.warn("Logout responded with", response.status);
        }
    } catch (error) {
        console.error("Error logging out:", error);
    } finally {
        clearDeviceCredentials();
        updateAuthState(false, null);
        showStatus(document.getElementById("loginStatus"), "");
        showStatus(document.getElementById("registerStatus"), "");
    }
}

function openAddWordModal({ english = "", danish = "", isExternalInput = true } = {}) {
    const modal = document.getElementById("addWordModal");
    const englishField = document.getElementById("addWordEnglish");
    const danishField = document.getElementById("addWordDanish");
    const status = document.getElementById("addWordStatus");

    if (!modal || !englishField || !danishField || !status) {
        return;
    }

    addWordState.english = toDisplayText(english);
    addWordState.danish = toDisplayText(danish);
    addWordState.isExternalInput = Boolean(isExternalInput);
    if (addWordState.english && addWordState.danish) {
        addWordState.danish = "";
    }

    englishField.value = addWordState.english;
    danishField.value = addWordState.danish;
    showStatus(status, "");

    modal.classList.remove("modal--hidden");
    englishField.focus();
}

function closeAddWordModal() {
    const modal = document.getElementById("addWordModal");
    const status = document.getElementById("addWordStatus");
    if (!modal || !status) {
        return;
    }
    showStatus(status, "");
    modal.classList.add("modal--hidden");
    addWordState.isExternalInput = true;
}

async function translateAddWord() {
    const englishField = document.getElementById("addWordEnglish");
    const danishField = document.getElementById("addWordDanish");
    const status = document.getElementById("addWordStatus");
    if (!englishField || !danishField || !status) {
        return;
    }

    const englishValue = englishField.value.trim();
    const danishValue = danishField.value.trim();

    let sourceField = englishField;
    let targetField = danishField;
    let direction = detectDirectionFromText(englishValue || danishValue);

    if (!englishValue && !danishValue) {
        showStatus(status, "Type something to translate.");
        return;
    }
    if (!englishValue && danishValue) {
        sourceField = danishField;
        targetField = englishField;
        direction = "da-en";
    } else if (englishValue && !danishValue) {
        sourceField = englishField;
        targetField = danishField;
        direction = "en-da";
    }

    const text = sourceField.value.trim();

    if (!text) {
        showStatus(status, "Type something to translate.");
        return;
    }

    showStatus(status, "Translating…", false);

    try {
        const response = await fetch("/translate", {
            method: "POST",
            headers: {
                "Content-Type": "application/json",
            },
            body: JSON.stringify({ text, direction }),
        });

        const data = await response.json();
        if (!response.ok) {
            showStatus(status, data.error || "Translation failed.");
            return;
        }

        const translation = toDisplayText(data.translation || "");
        targetField.value = translation;
        showStatus(status, "Filled suggestion.", false);
    } catch (error) {
        console.error("Error translating add-word entry:", error);
        showStatus(status, "Unable to translate right now.");
    }
}

async function saveWordFromModal() {
    const englishField = document.getElementById("addWordEnglish");
    const danishField = document.getElementById("addWordDanish");
    const status = document.getElementById("addWordStatus");

    if (!englishField || !danishField || !status) {
        return;
    }

    const englishText = englishField.value.trim();
    const danishText = danishField.value.trim();

    if (!englishText || !danishText) {
        showStatus(status, "Fill in both English and Danish first.");
        return;
    }

    const select = document.getElementById("addWordCollectionSelect");
    let collectionId = select?.value ?? null;

    if (collectionId === "__new__") {
        collectionId = await createCollectionFromInput("addWordNewCollectionName");
        if (!collectionId) {
            showStatus(status, "Enter a name for the new collection.");
            return;
        }
    }

    if (!collectionId) {
        showStatus(status, "Please select a collection.");
        return;
    }

    showStatus(status, "Saving…", false);
    try {
        const response = await fetch("/save", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
                english: englishText,
                danish: danishText,
                is_external_input: addWordState.isExternalInput,
                collection_id: collectionId !== "__default__" ? collectionId : null,
            }),
        });
        if (response.status === 401) { updateAuthState(false, null); return; }
        const result = await response.json();
        if (!response.ok || result.status !== "success") {
            showStatus(status, result.error || "Failed to save entry.");
            return;
        }
        closeAddWordModal();
        fetchEntries();
        fetchProgress();
    } catch (error) {
        console.error("Error saving from modal:", error);
        showStatus(status, "Unable to save right now.");
    }
}

async function deleteEntry(entryId) {
    if (!confirm("Delete this entry?")) {
        return;
    }

    try {
        const response = await fetch(`/entries/${entryId}`, {
            method: "DELETE",
            headers: {
                "Content-Type": "application/json",
            },
        });

        if (response.status === 401) {
            updateAuthState(false, null);
            showStatus(document.getElementById("loginStatus"), "Session expired. Please log in again.");
            return;
        }

        const data = await response.json();
        if (!response.ok || data.status !== "success") {
            alert(data.error || "Failed to delete entry.");
            return;
        }

        fetchEntries();
    } catch (error) {
        console.error("Error deleting entry:", error);
        alert("Unable to delete entry right now.");
    }
}

async function checkAuthStatus() {
    try {
        const response = await fetch("/auth/status");
        const data = await response.json();
        updateAuthState(Boolean(data.authenticated), data.username || null);
        setExerciseMode("flash_en");
        return Boolean(data.authenticated);
    } catch (error) {
        console.error("Error checking auth:", error);
        updateAuthState(false, null);
        return false;
    }
}

async function autoLoginFromSavedCredentials() {
    const savedCredentials = loadDeviceCredentials();
    if (!savedCredentials) {
        return;
    }

    await loginWithCredentials(savedCredentials.username, savedCredentials.password, {
        silent: true,
    });
}

function initApp() {
    registerServiceWorker();

    document.getElementById("translateButton")?.addEventListener("click", translateText);
    document.getElementById("toggleDirectionButton")?.addEventListener("click", toggleTranslationDirection);
    document.getElementById("saveButton")?.addEventListener("click", SaveToDatabase);
    document.getElementById("loginButton")?.addEventListener("click", loginUser);
    document.getElementById("registerButton")?.addEventListener("click", registerUser);
    document.getElementById("logoutButton")?.addEventListener("click", logoutUser);
    document.getElementById("entryModalExampleButton")?.addEventListener("click", () =>
        showEntryExample(false, false)
    );
    document.getElementById("entryModalExampleAddButton")?.addEventListener("click", () =>
        showEntryExample(true, true)
    );
    document.getElementById("captureExampleButton")?.addEventListener("click", generateCaptureExample);
    document.getElementById("captureExampleAddButton")?.addEventListener("click", generateCaptureExample);
    document.getElementById("entryModalPronounceButton")?.addEventListener("click", () => {
        const entryId = Number(
            document.getElementById("entryModalPronounceButton")?.dataset.entryId || 0
        );
        if (entryId) {
            playPronunciation(entryId);
        }
    });
    document.getElementById("entryModalClose")?.addEventListener("click", hideEntryModal);
    document.getElementById("entryModal")?.addEventListener("click", (event) => {
        if (event.target.id === "entryModal") {
            hideEntryModal();
        }
    });
    document.getElementById("achievementsMasteredStatBtn")?.addEventListener("click", showMasteredWordsModal);
    document.getElementById("masteredWordsClose")?.addEventListener("click", hideMasteredWordsModal);
    document.getElementById("masteredWordsModal")?.addEventListener("click", (event) => {
        if (event.target.id === "masteredWordsModal") {
            hideMasteredWordsModal();
        }
    });
    document.getElementById("addWordTranslate")?.addEventListener("click", translateAddWord);
    document.getElementById("addWordSave")?.addEventListener("click", saveWordFromModal);
    document.getElementById("addWordCancel")?.addEventListener("click", closeAddWordModal);
    document.getElementById("addWordModal")?.addEventListener("click", (event) => {
        if (event.target.id === "addWordModal") {
            closeAddWordModal();
        }
    });
    document.getElementById("capturePronounceButton")?.addEventListener("click", () => {
        const btn = document.getElementById("capturePronounceButton");
        playTtsText(document.getElementById("danishInput")?.value, btn);
    });
    document.getElementById("practiseCollectionsAddBtn")?.addEventListener("click", createCollectionFromPrompt);
    document.getElementById("practiseAddWordsBtn")?.addEventListener("click", () => {
        const collection = collectionPractiseState.activeCollection;
        if (collection) {
            openCaptureModal(collection.id);
        }
    });
    document.getElementById("captureModalClose")?.addEventListener("click", closeCaptureModal);
    document.getElementById("captureModal")?.addEventListener("click", (event) => {
        if (event.target.id === "captureModal") {
            closeCaptureModal();
        }
    });
    document.getElementById("goalsAcknowledgeBtn")?.addEventListener("click", acknowledgeGoalsReview);
    document.getElementById("goalsCommitBtn")?.addEventListener("click", commitGoals);
    document.getElementById("practiseCollectionBack")?.addEventListener("click", backToCollections);
    document.getElementById("practiseCollectionRenameBtn")?.addEventListener("click", renameActiveCollection);
    document.getElementById("practiseCollectionDeleteBtn")?.addEventListener("click", deleteActiveCollection);
    document.getElementById("practiseStartBtn")?.addEventListener("click", startCollectionExercise);
    document.getElementById("practiseExerciseBack")?.addEventListener("click", requestExitExercise);
    document.getElementById("practiseExerciseCheck")?.addEventListener("click", checkExerciseWriteAnswer);
    document.getElementById("practiseExerciseHint")?.addEventListener("click", showExerciseHint);
    document.getElementById("practiseExerciseTranslateBtn")?.addEventListener("click", showExerciseTranslation);
    document.getElementById("practiseExerciseNext")?.addEventListener("click", nextExercise);
    document.getElementById("practiseExerciseAgain")?.addEventListener("click", () => {
        document.getElementById("practiseExerciseDone")?.classList.add("is-hidden");
        document.getElementById("practiseExerciseBody")?.classList.remove("is-hidden");
        exitExercise();
    });
    document.getElementById("practiseExerciseInput")?.addEventListener("keydown", (event) => {
        if (event.key === "Enter") {
            if (collectionPractiseState.answered) {
                nextExercise();
            } else {
                checkExerciseWriteAnswer();
            }
        }
    });
    const tabs = document.querySelectorAll(".tab");
    tabs.forEach((tab) => {
        tab.addEventListener("click", () => switchView(tab.dataset.view));
    });

    document.getElementById("englishInput")?.addEventListener("input", () =>
        handleTranslationFieldInput("englishInput")
    );
    document.getElementById("danishInput")?.addEventListener("input", () =>
        handleTranslationFieldInput("danishInput")
    );

    setTranslationDirection(getTranslationDirection());

    prefillSavedCredentials();
    checkAuthStatus().then((isAuthenticated) => {
        if (!isAuthenticated) {
            autoLoginFromSavedCredentials();
        }
    });
}

document.addEventListener("DOMContentLoaded", initApp);
