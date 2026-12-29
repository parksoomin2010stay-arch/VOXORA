
const $ = id => document.getElementById(id);

const id = new URLSearchParams(location.search).get("id");

const mixerBtn = $("mixerBtn");
if (mixerBtn && id) {
    mixerBtn.href = "mixer.html?id=" + encodeURIComponent(id);
}


// =====================================
// CONSTANTS & VARIABLES
// =====================================

const TRACK_COLUMN_WIDTH = 240;
const PIXELS_PER_SECOND = 24;
const DEFAULT_BPM = 120;
const WAVE_HEIGHT = 85;

let project = null;
let recorder = null;
let stream = null;
let audioContext = null;
let analyser = null;
let animation = null;
let timerInterval = null;
let startTime = null;
let recordingStartedAt = null;
let recordingElapsedSeconds = 0;

let fontSize = 18;
let selectedTrackId = null;
let recordingTrack = null;
let seekPosition = 0;
let playheadAnimation = null;
let isSeeking = false;

const players = [];
const trackElements = new Map();

// Cache Worklet loading separately for each AudioContext.
const autoPitchModulePromises = new WeakMap();


// =====================================
// DATABASE
// =====================================

const dbPromise = new Promise((resolve, reject) => {
    const request = indexedDB.open("VoxoraDB", 1);

    request.onupgradeneeded = () => {
        const db = request.result;

        if (!db.objectStoreNames.contains("projects")) {
            db.createObjectStore("projects", { keyPath: "id" });
        }
    };

    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
});


// =====================================
// HELPERS
// =====================================

function newId() {
    return Date.now().toString(36) +
        Math.random().toString(36).slice(2, 8);
}

function showMessage(message) {
    const element = $("message");
    if (element) element.textContent = message;
}

function getTempo() {
    return Math.max(
        40,
        Math.min(240, Number(project?.tempo) || DEFAULT_BPM)
    );
}

function getBarDuration() {
    return 240 / getTempo();
}

function getSectionDuration() {
    if (!project || !Array.isArray(project.sections)) return 0;

    const totalBars = project.sections.reduce(
        (sum, section) =>
            sum + Math.max(1, Number(section.bars) || 1),
        0
    );

    return totalBars * getBarDuration();
}

function getMaxDuration() {
    return Math.max(
        0,
        ...players.map(audio =>
            Number.isFinite(audio.duration) ? audio.duration : 0
        )
    );
}

function getArrangementWidth() {
    const viewport = $("timelineViewport");

    const visibleWidth = viewport
        ? Math.max(500, viewport.clientWidth - TRACK_COLUMN_WIDTH)
        : 1200;

    const duration = Math.max(
        64,
        getMaxDuration(),
        getSectionDuration(),
        recordingElapsedSeconds
    );

    return Math.max(
        visibleWidth,
        Math.ceil(duration * PIXELS_PER_SECOND)
    );
}

function getAudioContextClass() {
    return window.AudioContext || window.webkitAudioContext;
}

function getPlaybackContext() {
    const AudioContextClass = getAudioContextClass();

    if (!AudioContextClass) {
        throw new Error("Web Audio API is not supported.");
    }

    if (
        !window.voxoraAudioContext ||
        window.voxoraAudioContext.state === "closed"
    ) {
        window.voxoraAudioContext = new AudioContextClass();
    }

    return window.voxoraAudioContext;
}

async function resumePlaybackContext() {
    const context = getPlaybackContext();

    if (context.state === "suspended") {
        await context.resume();
    }

    return context;
}


// =====================================
// AUTO-PITCH MODULE LOADER
// =====================================

async function ensureAutoPitchModule(context) {
    if (!context.audioWorklet) {
        throw new Error("AudioWorklet is not supported.");
    }

    if (typeof AudioWorkletNode === "undefined") {
        throw new Error("AudioWorkletNode is not supported.");
    }

    if (!autoPitchModulePromises.has(context)) {
        const moduleURL = new URL(
            "autopitch-processor.js",
            document.baseURI
        ).href;

        const promise = context.audioWorklet.addModule(moduleURL);

        autoPitchModulePromises.set(context, promise);
    }

    return autoPitchModulePromises.get(context);
}


// =====================================
// FX DEFAULTS & PRESETS
// =====================================

const EQ_PRESETS = {
    flat: [0, 0, 0],
    bass: [7, 2, 0],
    treble: [0, 2, 7],
    vocal: [-2, 3, 4],
    pop: [3, 2, 4],
    rock: [5, 1, 5],
    electronic: [6, 0, 6]
};

function prepareTrackFX(track) {
    if (!track.fx) track.fx = {};

    const defaults = {
        reverbEnabled: false,
        reverbMix: 35,
        echoEnabled: false,
        echoTime: 0.3,
        echoMix: 30,

        eqBass: 0,
        eqMid: 0,
        eqTreble: 0,
        eqPreset: "flat",

        autoPitchEnabled: false,
        autoPitchKey: "C",
        autoPitchScale: "major",
        autoPitchAmount: 100,
        autoPitchSpeed: 50,
        autoPitchHumanize: 30,
        autoPitchMode: "natural"
    };

    Object.keys(defaults).forEach(key => {
        if (track.fx[key] === undefined) {
            track.fx[key] = defaults[key];
        }
    });

    if (track.fx.autoPitchMode !== "hard") {
        track.fx.autoPitchMode = "natural";
    }
}


// =====================================
// REVERB IMPULSE
// =====================================

function createReverbImpulse(context) {
    const duration = 2.5;
    const decay = 2.5;

    const sampleRate = context.sampleRate;
    const length = Math.floor(sampleRate * duration);

    const impulse = context.createBuffer(
        2,
        length,
        sampleRate
    );

    for (let channel = 0; channel < 2; channel++) {
        const data = impulse.getChannelData(channel);

        for (let i = 0; i < length; i++) {
            const progress = i / length;

            data[i] =
                (Math.random() * 2 - 1) *
                Math.pow(1 - progress, decay);
        }
    }

    return impulse;
}


// =====================================
// AUTO-PITCH ROUTING
// =====================================

function setAutoPitchRouting(track, nodes) {
    if (!nodes || !nodes.panner || !nodes.lowShelf) return;

    const shouldEnable =
        !!track.fx?.autoPitchEnabled &&
        !!nodes.autoPitchNode;

    if (shouldEnable === nodes.autoPitchConnected) {
        return;
    }

    try {
        if (nodes.autoPitchConnected) {
            nodes.panner.disconnect(nodes.autoPitchNode);
            nodes.autoPitchNode.disconnect(nodes.lowShelf);

            nodes.autoPitchConnected = false;
        }

        if (shouldEnable) {
            nodes.panner.disconnect(nodes.lowShelf);

            nodes.panner.connect(nodes.autoPitchNode);
            nodes.autoPitchNode.connect(nodes.lowShelf);

            nodes.autoPitchConnected = true;
        } else {
            nodes.panner.connect(nodes.lowShelf);
        }

    } catch (error) {
        console.error("Auto-Pitch routing error:", error);

        try {
            nodes.panner.disconnect();

            if (nodes.autoPitchNode) {
                nodes.autoPitchNode.disconnect();
            }

            nodes.panner.connect(nodes.lowShelf);

            nodes.autoPitchConnected = false;

        } catch (fallbackError) {
            console.error("Audio routing fallback failed:", fallbackError);
        }
    }
}


// =====================================
// SEND AUTO-PITCH SETTINGS
// =====================================

function sendAutoPitchSettings(track, nodes) {
    if (!track || !nodes?.autoPitchNode) return;

    prepareTrackFX(track);

    const fx = track.fx;

    nodes.autoPitchNode.port.postMessage({
        type: "settings",
        settings: {
            enabled: !!fx.autoPitchEnabled,
            key: fx.autoPitchKey,
            scale: fx.autoPitchScale,
            amount: Number(fx.autoPitchAmount),
            speed: Number(fx.autoPitchSpeed),
            humanize: Number(fx.autoPitchHumanize),
            mode: fx.autoPitchMode
        }
    });
}


// =====================================
// CREATE TRACK AUDIO EFFECTS
// =====================================

function createTrackFX(track, elements, context) {
    const bus = context.createGain();

    const lowShelf = context.createBiquadFilter();
    lowShelf.type = "lowshelf";
    lowShelf.frequency.value = 250;

    const midPeak = context.createBiquadFilter();
    midPeak.type = "peaking";
    midPeak.frequency.value = 1000;
    midPeak.Q.value = 1;

    const highShelf = context.createBiquadFilter();
    highShelf.type = "highshelf";
    highShelf.frequency.value = 4000;

    const dryGain = context.createGain();

    const reverb = context.createConvolver();
    const reverbGain = context.createGain();

    reverb.buffer = createReverbImpulse(context);

    const delay = context.createDelay(2);
    const feedback = context.createGain();
    const echoGain = context.createGain();

    let autoPitchNode = null;

    // Create the Worklet only if its module loaded successfully.
    // It remains disconnected while Auto-Pitch is disabled.
    try {
        if (context.audioWorklet) {
            autoPitchNode = new AudioWorkletNode(
                context,
                "voxora-autopitch",
                {
                    numberOfInputs: 1,
                    numberOfOutputs: 1,
                    outputChannelCount: [2]
                }
            );

            autoPitchNode.port.onmessage = event => {
                if (event.data?.type !== "pitch") return;

                const pitch = event.data;

                const frequencyLabel = $("autoPitchDetected");
                const targetLabel = $("autoPitchTarget");

                if (
                    selectedTrackId === track.id &&
                    frequencyLabel
                ) {
                    frequencyLabel.textContent =
                        pitch.frequency.toFixed(1) + " Hz";
                }

                if (
                    selectedTrackId === track.id &&
                    targetLabel
                ) {
                    targetLabel.textContent =
                        pitch.targetFrequency.toFixed(1) + " Hz";
                }
            };
        }
    } catch (error) {
        console.warn("Auto-Pitch node unavailable:", error);
        autoPitchNode = null;
    }

    // Default route: bypass Auto-Pitch.
    elements.panner.connect(lowShelf);

    lowShelf.connect(midPeak);
    midPeak.connect(highShelf);

    highShelf.connect(dryGain);
    dryGain.connect(bus);

    // Reverb branch
    highShelf.connect(reverb);
    reverb.connect(reverbGain);
    reverbGain.connect(bus);

    // Echo branch
    highShelf.connect(delay);
    delay.connect(feedback);
    feedback.connect(delay);

    delay.connect(echoGain);
    echoGain.connect(bus);

    elements.gain = context.createGain();
    elements.analyser = context.createAnalyser();

    elements.analyser.fftSize = 256;
    elements.analyser.smoothingTimeConstant = 0.75;

    bus.connect(elements.gain);
    elements.gain.connect(elements.analyser);
    elements.analyser.connect(context.destination);

    elements.fxNodes = {
        context,
        bus,
        dryGain,
        reverb,
        reverbGain,
        delay,
        feedback,
        echoGain,
        lowShelf,
        midPeak,
        highShelf,
        autoPitchNode,
        autoPitchConnected: false,
        panner: elements.panner
    };

    sendAutoPitchSettings(track, elements.fxNodes);
    setAutoPitchRouting(track, elements.fxNodes);

    applyTrackFX(track, elements);
}


// =====================================
// APPLY TRACK FX
// =====================================

function applyTrackFX(track, elements) {
    if (!track || !elements || !elements.fxNodes) return;

    prepareTrackFX(track);

    const fx = track.fx;
    const nodes = elements.fxNodes;
    const now = nodes.context.currentTime;

    const reverbMix = Math.max(
        0,
        Math.min(100, Number(fx.reverbMix))
    ) / 100;

    const echoMix = Math.max(
        0,
        Math.min(100, Number(fx.echoMix))
    ) / 100;

    const echoTime = Math.max(
        0.05,
        Math.min(1, Number(fx.echoTime))
    );

    nodes.reverbGain.gain.setTargetAtTime(
        fx.reverbEnabled ? reverbMix : 0,
        now,
        0.015
    );

    nodes.echoGain.gain.setTargetAtTime(
        fx.echoEnabled ? echoMix : 0,
        now,
        0.015
    );

    nodes.delay.delayTime.setTargetAtTime(
        echoTime,
        now,
        0.015
    );

    nodes.feedback.gain.setTargetAtTime(
        fx.echoEnabled ? 0.35 : 0,
        now,
        0.015
    );

    nodes.lowShelf.gain.setTargetAtTime(
        Number(fx.eqBass) || 0,
        now,
        0.015
    );

    nodes.midPeak.gain.setTargetAtTime(
        Number(fx.eqMid) || 0,
        now,
        0.015
    );

    nodes.highShelf.gain.setTargetAtTime(
        Number(fx.eqTreble) || 0,
        now,
        0.015
    );

    // Update Worklet settings and switch the audio route.
    sendAutoPitchSettings(track, nodes);
    setAutoPitchRouting(track, nodes);
}


// =====================================
// LOAD PROJECT
// =====================================

async function loadProject() {
    try {
        if (!id) {
            showMessage("Project ID is missing.");
            return;
        }

        const db = await dbPromise;

        const request = db.transaction("projects")
            .objectStore("projects")
            .get(id);

        request.onsuccess = () => {
            project = request.result;

            if (!project) {
                showMessage("Project not found.");
                return;
            }

            project.tracks = Array.isArray(project.tracks)
                ? project.tracks
                : [];

            project.sections = Array.isArray(project.sections)
                ? project.sections.filter(section =>
                    ![
                        "section-intro",
                        "section-verse",
                        "section-chorus",
                        "section-verse-2",
                        "section-chorus-2",
                        "section-outro"
                    ].includes(section.id)
                )
                : [];

            project.tempo = Number(project.tempo) || DEFAULT_BPM;

            if (typeof project.masterVolume !== "number") {
                project.masterVolume = 80;
            }

            if ($("projectName")) {
                $("projectName").textContent =
                    project.name || "Untitled Project";
            }

            if ($("lyrics")) {
                $("lyrics").value = project.lyrics || "";
            }

            if ($("tempoInput")) {
                $("tempoInput").value = project.tempo;
            }

            project.tracks.forEach(track => {
                if (!track.id) track.id = newId();

                if (track.volume === undefined) track.volume = 1;
                if (track.pan === undefined) track.pan = 0;
                if (track.muted === undefined) track.muted = false;
                if (track.solo === undefined) track.solo = false;

                prepareTrackFX(track);
                showTrack(track);
            });

            if (project.tracks.length) {
                selectTrack(project.tracks[0].id);
            }

            updateEmpty();
            renderTimeline();
            showMessage("");
        };

        request.onerror = () => {
            showMessage("Could not load project.");
        };

    } catch (error) {
        console.error(error);
        showMessage("Could not load project.");
    }
}


// =====================================
// SAVE PROJECT
// =====================================

async function saveProject() {
    if (!project) {
        showMessage("Project is not loaded yet.");
        return;
    }

    if ($("lyrics")) {
        project.lyrics = $("lyrics").value;
    }

    project.tempo = getTempo();

    try {
        const db = await dbPromise;
        const tx = db.transaction("projects", "readwrite");

        tx.objectStore("projects").put(project);

        tx.oncomplete = () => {
            showMessage("Project saved successfully.");
        };

        tx.onerror = () => {
            console.error(tx.error);
            showMessage("Save failed.");
        };

    } catch (error) {
        console.error(error);
        showMessage("Save failed.");
    }
}


// =====================================
// EMPTY STATE
// =====================================

function updateEmpty() {
    if (!$("empty")) return;

    $("empty").hidden = !!(
        project && project.tracks.length > 0
    );
}


// =====================================
// AUDIO PLAYERS
// =====================================

function updatePlayers() {
    if (!project) return;

    const hasSolo = project.tracks.some(track => track.solo);

    const masterVolume = Math.max(
        0,
        Math.min(100, Number(project.masterVolume ?? 80))
    ) / 100;

    project.tracks.forEach(track => {
        const elements = trackElements.get(track.id);

        if (!elements || !elements.audio) return;

        elements.audio.muted =
            track.muted || (hasSolo && !track.solo);

        const trackVolume = Math.max(
            0,
            Math.min(1, Number(track.volume ?? 1))
        );

        const pan = Math.max(
            -1,
            Math.min(1, Number(track.pan ?? 0))
        );

        if (elements.gain) {
            elements.gain.gain.value =
                trackVolume * masterVolume;
        }

        if (elements.panner) {
            elements.panner.pan.value = pan;
        }
    });
}

function removePlayer(elements) {
    if (!elements) return;

    if (elements.audio) {
        elements.audio.pause();

        const index = players.indexOf(elements.audio);

        if (index !== -1) {
            players.splice(index, 1);
        }
    }

    [
        "source",
        "panner",
        "gain",
        "analyser"
    ].forEach(key => {
        if (elements[key]) {
            try {
                elements[key].disconnect();
            } catch (error) {
                console.warn(error);
            }
        }
    });

    if (elements.fxNodes) {
        Object.values(elements.fxNodes).forEach(node => {
            if (node && typeof node.disconnect === "function") {
                try {
                    node.disconnect();
                } catch (error) {
                    console.warn(error);
                }
            }
        });
    }

    if (elements.objectURL) {
        URL.revokeObjectURL(elements.objectURL);
    }

    elements.audio = null;
    elements.objectURL = null;
    elements.source = null;
    elements.panner = null;
    elements.gain = null;
    elements.analyser = null;
    elements.fxNodes = null;

    if (elements.meterFill) {
        elements.meterFill.style.width = "0%";
    }
}


// =====================================
// CREATE AUDIO PLAYER
// =====================================

async function createPlayer(track, elements) {
    removePlayer(elements);

    if (!track.blob) {
        drawEmptyWave(elements.canvas);
        renderTimeline();
        return;
    }

    try {
        const context = getPlaybackContext();

        prepareTrackFX(track);

        // Load the Worklet before creating its node.
        // If it fails, normal playback still works.
        try {
            await ensureAutoPitchModule(context);
        } catch (workletError) {
            console.warn(
                "Auto-Pitch module could not load. Using normal audio route.",
                workletError
            );
        }

        elements.objectURL = URL.createObjectURL(track.blob);

        elements.audio = new Audio(elements.objectURL);
        elements.audio.preload = "auto";

        elements.source =
            context.createMediaElementSource(elements.audio);

        elements.panner = context.createStereoPanner();

        elements.source.connect(elements.panner);

        createTrackFX(track, elements, context);

        elements.audio.addEventListener("loadedmetadata", () => {
            if (Number.isFinite(elements.audio.duration)) {
                elements.audio.currentTime = Math.min(
                    seekPosition,
                    elements.audio.duration
                );
            }

            renderTimeline();
        });

        elements.audio.addEventListener("ended", () => {
            if (!players.some(audio => !audio.paused && !audio.ended)) {
                if (playheadAnimation) {
                    cancelAnimationFrame(playheadAnimation);
                    playheadAnimation = null;
                }

                updatePlayhead();
                resetTrackMeters();
            }
        });

        players.push(elements.audio);

        updatePlayers();
        renderTimeline();

        drawWave(track.blob, elements.canvas);

    } catch (error) {
        console.error(error);
        showMessage("Could not create audio player.");
    }
}


// =====================================
// TIMELINE
// =====================================

function renderTimeline() {
    if (!project) return;

    const canvas = $("timelineCanvas");
    const ruler = $("timeRuler");
    const sectionLane = $("sectionLane");

    if (!canvas || !ruler || !sectionLane) return;

    const arrangementWidth = getArrangementWidth();
    const barWidth = getBarDuration() * PIXELS_PER_SECOND;

    canvas.style.setProperty(
        "--arrangement-width",
        arrangementWidth + "px"
    );

    canvas.style.setProperty(
        "--bar-width",
        barWidth + "px"
    );

    canvas.style.width =
        (TRACK_COLUMN_WIDTH + arrangementWidth) + "px";

    ruler.style.width = arrangementWidth + "px";
    sectionLane.style.width = arrangementWidth + "px";

    renderRuler(ruler, arrangementWidth, barWidth);
    renderSections(sectionLane, arrangementWidth);

    resizeWaveforms(arrangementWidth);
    updatePlayhead();
}

function renderRuler(ruler, width, barWidth) {
    ruler.innerHTML = "";

    const numberOfBars = Math.ceil(width / barWidth);

    for (let i = 0; i < numberOfBars; i++) {
        const tick = document.createElement("div");

        tick.className = "ruler-tick";

        if (i % 4 === 0) {
            tick.classList.add("major");
        }

        tick.style.left = (i * barWidth) + "px";

        const label = document.createElement("span");
        label.textContent = i + 1;

        tick.appendChild(label);
        ruler.appendChild(tick);
    }
}

function renderSections(sectionLane, arrangementWidth) {
    sectionLane.innerHTML = "";

    let currentPosition = 0;
    const barDuration = getBarDuration();

    project.sections.forEach(section => {
        const sectionWidth =
            Math.max(1, Number(section.bars) || 1) *
            barDuration *
            PIXELS_PER_SECOND;

        const block = document.createElement("button");

        block.type = "button";
        block.className = "section-block";
        block.textContent = section.name;
        block.title = section.name + " — Click to rename";

        block.dataset.sectionId = section.id;

        block.style.left = currentPosition + "px";
        block.style.width = sectionWidth + "px";

        block.addEventListener("click", event => {
            event.stopPropagation();

            const newName = prompt(
                "Enter section name:",
                section.name
            );

            if (newName && newName.trim()) {
                section.name = newName.trim();
                renderTimeline();
                showMessage("Section renamed. Save your project.");
            }
        });

        sectionLane.appendChild(block);
        currentPosition += sectionWidth;
    });

    sectionLane.style.minWidth = arrangementWidth + "px";
}

function resizeWaveforms(width) {
    trackElements.forEach((elements, trackId) => {
        const canvas = elements.canvas;

        if (
            canvas.width === width &&
            canvas.height === WAVE_HEIGHT
        ) return;

        canvas.width = width;
        canvas.height = WAVE_HEIGHT;

        const track = project.tracks.find(
            item => item.id === trackId
        );

        if (track && track.blob) {
            drawWave(track.blob, canvas);
        } else {
            drawEmptyWave(canvas);
        }
    });
}

function updatePlayhead() {
    const playhead = $("playhead");

    if (!playhead) return;

    playhead.style.left =
        TRACK_COLUMN_WIDTH +
        seekPosition * PIXELS_PER_SECOND +
        "px";
}

function seekAllTracks(time) {
    seekPosition = Math.max(0, time);

    const maxDuration = getMaxDuration();

    if (maxDuration > 0 && !recordingTrack) {
        seekPosition = Math.min(seekPosition, maxDuration);
    }

    players.forEach(audio => {
        if (!Number.isFinite(audio.duration)) return;

        audio.currentTime = Math.min(
            seekPosition,
            audio.duration
        );
    });

    updatePlayhead();
}

function seekFromPointer(event) {
    const viewport = $("timelineViewport");

    if (!viewport) return;

    const rect = viewport.getBoundingClientRect();

    const contentX =
        event.clientX -
        rect.left +
        viewport.scrollLeft -
        TRACK_COLUMN_WIDTH;

    seekAllTracks(
        Math.max(0, contentX / PIXELS_PER_SECOND)
    );
}

const timelineViewport = $("timelineViewport");

if (timelineViewport) {
    timelineViewport.addEventListener("pointerdown", event => {
        if (event.target.closest(".section-block")) return;

        const target = event.target.closest(
            ".ruler-area, .section-area, .wave-area"
        );

        if (!target) return;

        event.preventDefault();

        isSeeking = true;

        timelineViewport.setPointerCapture(event.pointerId);

        seekFromPointer(event);
    });

    timelineViewport.addEventListener("pointermove", event => {
        if (!isSeeking) return;
        seekFromPointer(event);
    });

    timelineViewport.addEventListener("pointerup", () => {
        isSeeking = false;
    });

    timelineViewport.addEventListener("pointercancel", () => {
        isSeeking = false;
    });

    timelineViewport.addEventListener("lostpointercapture", () => {
        isSeeking = false;
    });
}


// =====================================
// AUDIO LEVEL METERS
// =====================================

function updateTrackMeters() {
    trackElements.forEach(elements => {
        if (!elements.analyser || !elements.meterFill) return;

        const data = new Uint8Array(
            elements.analyser.frequencyBinCount
        );

        elements.analyser.getByteFrequencyData(data);

        let total = 0;

        for (const value of data) {
            total += value;
        }

        const average = data.length ? total / data.length : 0;

        const level = Math.min(
            100,
            Math.round((average / 255) * 100 * 2.2)
        );

        elements.meterFill.style.width = level + "%";
    });
}

function resetTrackMeters() {
    trackElements.forEach(elements => {
        if (elements.meterFill) {
            elements.meterFill.style.width = "0%";
        }
    });
}


// =====================================
// PLAYHEAD ANIMATION
// =====================================

function updatePlaybackPosition() {
    const playingAudio = players.find(
        audio => !audio.paused && !audio.ended
    );

    updateTrackMeters();

    if (!playingAudio) {
        playheadAnimation = null;
        updatePlayhead();
        resetTrackMeters();
        return;
    }

    if (!isSeeking) {
        seekPosition = playingAudio.currentTime;
        updatePlayhead();
    }

    playheadAnimation = requestAnimationFrame(
        updatePlaybackPosition
    );
}


// =====================================
// WAVEFORM
// =====================================

function drawEmptyWave(canvas) {
    if (!canvas) return;

    const ctx = canvas.getContext("2d");

    ctx.clearRect(0, 0, canvas.width, canvas.height);

    ctx.fillStyle = "#263b50";
    ctx.font = "14px Arial";

    ctx.fillText(
        "Empty Track - Ready to record",
        20,
        45
    );
}

async function drawWave(blob, canvas) {
    if (!blob || !canvas) {
        drawEmptyWave(canvas);
        return;
    }

    const AudioContextClass = getAudioContextClass();

    if (!AudioContextClass) {
        showMessage("Audio is not supported in this browser.");
        return;
    }

    let context;

    try {
        context = new AudioContextClass();

        const buffer = await context.decodeAudioData(
            await blob.arrayBuffer()
        );

        const data = buffer.getChannelData(0);
        const ctx = canvas.getContext("2d");

        const width = canvas.width;
        const height = canvas.height;

        const waveformWidth = Math.min(
            width,
            Math.ceil(buffer.duration * PIXELS_PER_SECOND)
        );

        ctx.clearRect(0, 0, width, height);

        if (!waveformWidth) {
            drawEmptyWave(canvas);
            return;
        }

        ctx.fillStyle = "#4db8e8";

        for (let x = 0; x < waveformWidth; x++) {
            const start = Math.floor(
                x * data.length / waveformWidth
            );

            const end = Math.max(
                start + 1,
                Math.floor((x + 1) * data.length / waveformWidth)
            );

            let peak = 0;

            for (let j = start; j < end; j++) {
                peak = Math.max(
                    peak,
                    Math.abs(data[j] || 0)
                );
            }

            const h = Math.max(2, peak * (height - 10));

            ctx.fillRect(
                x,
                (height - h) / 2,
                2,
                h
            );
        }

    } catch (error) {
        console.error(error);
        showMessage("Waveform unavailable.");

    } finally {
        if (context && context.state !== "closed") {
            await context.close();
        }
    }
}


// =====================================
// TRACK SELECTION
// =====================================

function selectTrack(trackId) {
    selectedTrackId = trackId;

    trackElements.forEach((elements, key) => {
        elements.row.classList.toggle(
            "selected-track",
            key === trackId
        );
    });

    const track = project?.tracks.find(
        item => item.id === trackId
    );

    if (track) {
        updateFXTrackNames(track);

        if ($("autoPitchPanel")?.classList.contains("active")) {
            updateAutoPitchUI(track);
        }
    }
}

function updateFXTrackNames(track) {
    const name = track
        ? track.name
        : "No track selected";

    [
        "fxTrackName",
        "eqTrackName",
        "reverbTrackName",
        "echoTrackName",
        "autoPitchTrackName"
    ].forEach(elementId => {
        if ($(elementId)) {
            $(elementId).textContent = name;
        }
    });
}


// =====================================
// FX PANEL NAVIGATION
// =====================================

function hideAllFXPanels() {
    [
        "fxPanel",
        "eqPanel",
        "reverbPanel",
        "echoPanel",
        "autoPitchPanel"
    ].forEach(panelId => {
        const panel = $(panelId);

        if (panel) {
            panel.classList.remove("active");
            panel.hidden = true;
        }
    });
}

function showFXPanel(panelId) {
    hideAllFXPanels();

    const panel = $(panelId);

    if (!panel) {
        showMessage("FX panel not found.");
        return;
    }

    panel.hidden = false;
    panel.classList.add("active");
}

function getSelectedTrack() {
    if (!project || !selectedTrackId) return null;

    return project.tracks.find(
        track => track.id === selectedTrackId
    ) || null;
}

function requireSelectedTrack() {
    const track = getSelectedTrack();

    if (!track) {
        showMessage("Select a track first.");
        return null;
    }

    prepareTrackFX(track);
    updateFXTrackNames(track);

    return track;
}

function openFXPanel(trackId = selectedTrackId) {
    if (trackId) {
        selectTrack(trackId);
    }

    const track = requireSelectedTrack();

    if (!track) return;

    updateReverbEchoUI(track);
    updateEQUI(track);

    showFXPanel("fxPanel");
}

function closeFXPanel() {
    hideAllFXPanels();
}

function openEQPanel() {
    const track = requireSelectedTrack();

    if (!track) return;

    updateEQUI(track);
    showFXPanel("eqPanel");
}

function openReverbPanel() {
    const track = requireSelectedTrack();

    if (!track) return;

    updateReverbEchoUI(track);
    showFXPanel("reverbPanel");
}

function openEchoPanel() {
    const track = requireSelectedTrack();

    if (!track) return;

    updateReverbEchoUI(track);
    showFXPanel("echoPanel");
}


// =====================================
// FX UI
// =====================================

function updateReverbEchoUI(track) {
    if (!track) return;

    prepareTrackFX(track);

    if ($("reverbToggle")) {
        $("reverbToggle").checked = track.fx.reverbEnabled;
    }

    if ($("reverbMix")) {
        $("reverbMix").value = track.fx.reverbMix;
    }

    if ($("reverbMixValue")) {
        $("reverbMixValue").textContent =
            track.fx.reverbMix + "%";
    }

    if ($("echoToggle")) {
        $("echoToggle").checked = track.fx.echoEnabled;
    }

    if ($("echoTime")) {
        $("echoTime").value = track.fx.echoTime;
    }

    if ($("echoTimeValue")) {
        $("echoTimeValue").textContent =
            Number(track.fx.echoTime).toFixed(2) + " s";
    }

    if ($("echoMix")) {
        $("echoMix").value = track.fx.echoMix;
    }

    if ($("echoMixValue")) {
        $("echoMixValue").textContent =
            track.fx.echoMix + "%";
    }
}

function updateEQUI(track) {
    if (!track) return;

    prepareTrackFX(track);

    const values = {
        eqBass: track.fx.eqBass,
        eqMid: track.fx.eqMid,
        eqTreble: track.fx.eqTreble
    };

    Object.entries(values).forEach(([key, value]) => {
        if ($(key)) {
            $(key).value = value;
        }

        const label = $(key + "Value");

        if (label) {
            label.textContent = value + " dB";
        }
    });

    document.querySelectorAll("[data-eq-preset]").forEach(button => {
        button.classList.toggle(
            "active",
            button.dataset.eqPreset === track.fx.eqPreset
        );
    });
}


// =====================================
// UPDATE FX SETTINGS
// =====================================

function updateSelectedTrackFX() {
    const track = getSelectedTrack();

    if (!track) return;

    prepareTrackFX(track);

    if ($("reverbToggle")) {
        track.fx.reverbEnabled = $("reverbToggle").checked;
    }

    if ($("reverbMix")) {
        track.fx.reverbMix = Number($("reverbMix").value);
    }

    if ($("echoToggle")) {
        track.fx.echoEnabled = $("echoToggle").checked;
    }

    if ($("echoTime")) {
        track.fx.echoTime = Number($("echoTime").value);
    }

    if ($("echoMix")) {
        track.fx.echoMix = Number($("echoMix").value);
    }

    const elements = trackElements.get(track.id);

    if (elements) {
        applyTrackFX(track, elements);
    }

    updateReverbEchoUI(track);

    showMessage(
        "FX updated for " + track.name + ". Save your project."
    );
}


// =====================================
// EQUALIZER CONTROL
// =====================================

function updateEQValue(key, value) {
    const track = getSelectedTrack();

    if (!track) return;

    prepareTrackFX(track);

    const number = Math.max(
        -12,
        Math.min(12, Number(value))
    );

    track.fx[key] = number;
    track.fx.eqPreset = "custom";

    const label = $(key + "Value");

    if (label) {
        label.textContent = number + " dB";
    }

    document.querySelectorAll("[data-eq-preset]").forEach(button => {
        button.classList.remove("active");
    });

    const elements = trackElements.get(track.id);

    if (elements) {
        applyTrackFX(track, elements);
    }

    showMessage("Equalizer updated. Save your project.");
}

function applyEQPreset(presetName) {
    const track = getSelectedTrack();

    if (!track) {
        showMessage("Select a track first.");
        return;
    }

    const values = EQ_PRESETS[presetName];

    if (!values) return;

    prepareTrackFX(track);

    track.fx.eqBass = values[0];
    track.fx.eqMid = values[1];
    track.fx.eqTreble = values[2];
    track.fx.eqPreset = presetName;

    updateEQUI(track);

    const elements = trackElements.get(track.id);

    if (elements) {
        applyTrackFX(track, elements);
    }

    showMessage(
        presetName.charAt(0).toUpperCase() +
        presetName.slice(1) +
        " preset applied. Save your project."
    );
}

function resetEQ() {
    applyEQPreset("flat");
}


// =====================================
// AUTO-PITCH UI
// =====================================

// =====================================
// AUTO-PITCH UI
// =====================================

function updateAutoPitchUI(track) {
    if (!track) return;

    prepareTrackFX(track);

    const fx = track.fx;

    if ($("autoPitchToggle")) {
        $("autoPitchToggle").checked = fx.autoPitchEnabled;
    }

    if ($("autoPitchKey")) {
        $("autoPitchKey").value = fx.autoPitchKey;
    }

    if ($("autoPitchScale")) {
        $("autoPitchScale").value = fx.autoPitchScale;
    }

    if ($("autoPitchAmount")) {
        $("autoPitchAmount").value = fx.autoPitchAmount;
    }

    if ($("autoPitchSpeed")) {
        $("autoPitchSpeed").value = fx.autoPitchSpeed;
    }

    if ($("autoPitchHumanize")) {
        $("autoPitchHumanize").value = fx.autoPitchHumanize;
    }

    if ($("autoPitchMode")) {
        $("autoPitchMode").value = fx.autoPitchMode;
    }

    if ($("autoPitchAmountValue")) {
        $("autoPitchAmountValue").textContent =
            fx.autoPitchAmount + "%";
    }

    if ($("autoPitchSpeedValue")) {
        $("autoPitchSpeedValue").textContent =
            fx.autoPitchSpeed + " ms";
    }

    if ($("autoPitchHumanizeValue")) {
        $("autoPitchHumanizeValue").textContent =
            fx.autoPitchHumanize + "%";
    }

    // Update rotary knob
    const knob = $("autoPitchKnob");

    if (knob) {
        const amount = Math.max(
            0,
            Math.min(200, Number(fx.autoPitchAmount))
        );

        const angle = -135 + (amount / 200) * 270;

        knob.style.setProperty(
            "--knob-angle",
            angle + "deg"
        );

        knob.setAttribute("aria-valuenow", amount);
    }
}


// =====================================
// OPEN AUTO-PITCH PANEL
// =====================================

function openAutoPitchPanel() {
    const track = requireSelectedTrack();

    if (!track) return;

    updateAutoPitchUI(track);
    showFXPanel("autoPitchPanel");
}


// =====================================
// UPDATE AUTO-PITCH SETTINGS
// =====================================

function updateAutoPitchSettings() {
    const track = getSelectedTrack();

    if (!track) return;

    prepareTrackFX(track);

    if ($("autoPitchToggle")) {
        track.fx.autoPitchEnabled =
            $("autoPitchToggle").checked;
    }

    if ($("autoPitchKey")) {
        track.fx.autoPitchKey =
            $("autoPitchKey").value;
    }

    if ($("autoPitchScale")) {
        track.fx.autoPitchScale =
            $("autoPitchScale").value;
    }

    if ($("autoPitchAmount")) {
        track.fx.autoPitchAmount =
            Number($("autoPitchAmount").value);
    }

    if ($("autoPitchSpeed")) {
        track.fx.autoPitchSpeed =
            Number($("autoPitchSpeed").value);
    }

    if ($("autoPitchHumanize")) {
        track.fx.autoPitchHumanize =
            Number($("autoPitchHumanize").value);
    }

    if ($("autoPitchMode")) {
        track.fx.autoPitchMode =
            $("autoPitchMode").value === "hard"
                ? "hard"
                : "natural";
    }

    const elements = trackElements.get(track.id);

    if (elements) {
        applyTrackFX(track, elements);
    }

    updateAutoPitchUI(track);

    showMessage(
        track.fx.autoPitchEnabled
            ? "Auto-Pitch enabled. Save your project."
            : "Auto-Pitch bypassed. Save your project."
    );
}


// =====================================
// AUTO-PITCH BUTTONS & CONTROLS
// =====================================

if ($("openAutoPitch")) {
    $("openAutoPitch").addEventListener(
        "click",
        openAutoPitchPanel
    );
}

if ($("closeAutoPitch")) {
    $("closeAutoPitch").addEventListener(
        "click",
        closeFXPanel
    );
}

if ($("backFromAutoPitch")) {
    $("backFromAutoPitch").addEventListener(
        "click",
        openFXPanel
    );
}


// Standard Auto-Pitch controls

[
    "autoPitchToggle",
    "autoPitchKey",
    "autoPitchScale",
    "autoPitchMode"
].forEach(controlId => {
    const control = $(controlId);

    if (control) {
        control.addEventListener(
            "change",
            updateAutoPitchSettings
        );
    }
});


// Auto-Pitch sliders

[
    "autoPitchAmount",
    "autoPitchSpeed",
    "autoPitchHumanize"
].forEach(controlId => {
    const control = $(controlId);

    if (control) {
        control.addEventListener(
            "input",
            updateAutoPitchSettings
        );
    }
});


// =====================================
// AUTO-PITCH ROTARY KNOB
// =====================================

const autoPitchKnob = $("autoPitchKnob");
const autoPitchAmount = $("autoPitchAmount");

if (autoPitchKnob && autoPitchAmount) {

    let knobDragging = false;
    let knobStartY = 0;
    let knobStartValue = 0;

    function setKnobAmount(value) {
        const amount = Math.max(
            0,
            Math.min(200, Math.round(value))
        );

        autoPitchAmount.value = amount;

        autoPitchAmount.dispatchEvent(
            new Event("input", { bubbles: true })
        );
    }

    // Start dragging
    autoPitchKnob.addEventListener("pointerdown", event => {
        event.preventDefault();

        knobDragging = true;
        knobStartY = event.clientY;
        knobStartValue = Number(autoPitchAmount.value);

        autoPitchKnob.setPointerCapture(event.pointerId);
    });

    // Rotate knob by dragging vertically
    autoPitchKnob.addEventListener("pointermove", event => {
        if (!knobDragging) return;

        const movement = knobStartY - event.clientY;

        setKnobAmount(
            knobStartValue + movement
        );
    });

    // Stop dragging
    function stopKnobDragging() {
        knobDragging = false;
    }

    autoPitchKnob.addEventListener(
        "pointerup",
        stopKnobDragging
    );

    autoPitchKnob.addEventListener(
        "pointercancel",
        stopKnobDragging
    );

    autoPitchKnob.addEventListener(
        "lostpointercapture",
        stopKnobDragging
    );

    // Keyboard support
    autoPitchKnob.addEventListener("keydown", event => {
        let value = Number(autoPitchAmount.value);

        if (
            event.key === "ArrowUp" ||
            event.key === "ArrowRight"
        ) {
            value += 1;
        } else if (
            event.key === "ArrowDown" ||
            event.key === "ArrowLeft"
        ) {
            value -= 1;
        } else if (event.key === "Home") {
            value = 0;
        } else if (event.key === "End") {
            value = 200;
        } else {
            return;
        }

        event.preventDefault();
        setKnobAmount(value);
    });
}


// =====================================
// CREATE TRACK
// =====================================

function showTrack(track) {
    prepareTrackFX(track);

    const row = document.createElement("div");
    row.className = "audio-track";
    row.dataset.trackId = track.id;

    const info = document.createElement("div");
    info.className = "track-info";

    const topBar = document.createElement("div");
    topBar.className = "track-top-bar";

    const trackNumber = document.createElement("span");
    trackNumber.className = "track-number";

    trackNumber.textContent =
        String(project.tracks.indexOf(track) + 1).padStart(2, "0");

    const settingsButton = document.createElement("button");
    settingsButton.type = "button";
    settingsButton.className = "track-settings";
    settingsButton.textContent = "⚙";
    settingsButton.title = "Track settings";
    settingsButton.setAttribute("aria-expanded", "false");

    topBar.append(trackNumber, settingsButton);

    const nameInput = document.createElement("input");
    nameInput.className = "track-name";
    nameInput.value = track.name || "Untitled Track";
    nameInput.title = "Track name";

    const levelMeter = document.createElement("div");
    levelMeter.className = "track-level-meter";

    const meterFill = document.createElement("div");
    meterFill.className = "track-level-fill";

    const meterLabel = document.createElement("span");
    meterLabel.className = "track-level-label";
    meterLabel.textContent = "LEVEL";

    levelMeter.appendChild(meterFill);

    const meterContainer = document.createElement("div");
    meterContainer.className = "track-level-container";

    meterContainer.append(meterLabel, levelMeter);

    nameInput.onchange = () => {
        track.name = nameInput.value.trim() || "Untitled Track";
        nameInput.value = track.name;

        if (selectedTrackId === track.id) {
            updateFXTrackNames(track);
        }

        showMessage("Track renamed. Save your project.");
    };

    const settings = document.createElement("div");
    settings.className = "track-settings-panel";
    settings.hidden = true;

    const addAudio = document.createElement("button");
    addAudio.type = "button";
    addAudio.textContent = "+ Add Audio";
    addAudio.className = "track-add-audio";

    const controlRow = document.createElement("div");
    controlRow.className = "track-control-row";

    const mute = document.createElement("button");
    mute.type = "button";
    mute.className = "track-mute";
    mute.textContent = track.muted ? "Unmute" : "Mute";

    const solo = document.createElement("button");
    solo.type = "button";
    solo.className = "track-solo";
    solo.textContent = track.solo ? "Solo On" : "Solo";

    const remove = document.createElement("button");
    remove.type = "button";
    remove.className = "track-delete";
    remove.textContent = "Delete";

    controlRow.append(mute, solo, remove);

    const volumeLabel = document.createElement("label");
    volumeLabel.className = "volume-label";
    volumeLabel.textContent = "Volume";

    const volume = document.createElement("input");
    volume.type = "range";
    volume.min = 0;
    volume.max = 1;
    volume.step = 0.01;
    volume.value = track.volume;
    volume.className = "track-volume";

    const panLabel = document.createElement("label");
    panLabel.className = "volume-label";
    panLabel.textContent = "Pan";

    const pan = document.createElement("input");
    pan.type = "range";
    pan.min = -1;
    pan.max = 1;
    pan.step = 0.01;
    pan.value = track.pan ?? 0;
    pan.className = "track-pan";

    const panValue = document.createElement("span");
    panValue.className = "pan-value";
    panValue.textContent = getPanLabel(track.pan ?? 0);

    const fxButton = document.createElement("button");
    fxButton.type = "button";
    fxButton.className = "track-fx-btn";
    fxButton.textContent = "✨ FX";
    fxButton.title = "Track Audio Effects";

    fxButton.addEventListener("click", event => {
        event.stopPropagation();
        openFXPanel(track.id);
    });

    settings.append(
        addAudio,
        controlRow,
        volumeLabel,
        volume,
        panLabel,
        pan,
        panValue,
        fxButton
    );

    info.append(
        topBar,
        nameInput,
        meterContainer,
        settings
    );

    const area = document.createElement("div");
    area.className = "wave-area";

    const canvas = document.createElement("canvas");
    canvas.width = getArrangementWidth();
    canvas.height = WAVE_HEIGHT;

    area.appendChild(canvas);
    row.append(info, area);

    $("tracks").appendChild(row);

    const trackData = {
        row,
        canvas,
        nameInput,
        volume,
        pan,
        panValue,
        mute,
        solo,
        settings,
        settingsButton,
        audio: null,
        objectURL: null,
        source: null,
        panner: null,
        gain: null,
        analyser: null,
        fxNodes: null,
        meterFill
    };

    trackElements.set(track.id, trackData);

    if (track.blob) {
        createPlayer(track, trackData);
    } else {
        drawEmptyWave(canvas);
    }

    row.onclick = event => {
        if (event.target.closest("button")) return;
        if (event.target === nameInput) return;

        selectTrack(track.id);
    };

    settingsButton.onclick = event => {
        event.stopPropagation();

        settings.hidden = !settings.hidden;

        settingsButton.setAttribute(
            "aria-expanded",
            String(!settings.hidden)
        );

        selectTrack(track.id);
    };

    nameInput.onclick = event => {
        event.stopPropagation();
        selectTrack(track.id);
    };

    addAudio.onclick = event => {
        event.stopPropagation();

        selectTrack(track.id);

        const picker = document.createElement("input");
        picker.type = "file";
        picker.accept = "audio/*";

        picker.onchange = () => {
            const file = picker.files[0];

            if (!file) return;

            track.blob = file;

            if (
                !track.name ||
                track.name === "New Track" ||
                track.name.startsWith("Track ")
            ) {
                track.name = file.name;
                nameInput.value = file.name;
            }

            createPlayer(track, trackData);

            showMessage("Audio added. Save your project.");
        };

        picker.click();
    };

    mute.onclick = event => {
        event.stopPropagation();

        track.muted = !track.muted;
        mute.textContent = track.muted ? "Unmute" : "Mute";

        updatePlayers();
    };

    solo.onclick = event => {
        event.stopPropagation();

        track.solo = !track.solo;
        solo.textContent = track.solo ? "Solo On" : "Solo";

        updatePlayers();
    };

    volume.oninput = () => {
        track.volume = Number(volume.value);
        updatePlayers();
    };

    pan.oninput = () => {
        track.pan = Number(pan.value);
        panValue.textContent = getPanLabel(track.pan);
        updatePlayers();
    };

    remove.onclick = event => {
        event.stopPropagation();

        if (recordingTrack === track) {
            showMessage("Stop recording before deleting this track.");
            return;
        }

        removePlayer(trackData);

        trackElements.delete(track.id);
        row.remove();

        project.tracks = project.tracks.filter(
            item => item.id !== track.id
        );

        if (selectedTrackId === track.id) {
            selectedTrackId = null;
            hideAllFXPanels();

            if (project.tracks.length) {
                selectTrack(project.tracks[0].id);
            }
        }

        project.tracks.forEach((item, index) => {
            const elements = trackElements.get(item.id);

            if (elements) {
                const number =
                    elements.row.querySelector(".track-number");

                if (number) {
                    number.textContent =
                        String(index + 1).padStart(2, "0");
                }
            }
        });

        updateEmpty();
        updatePlayers();
        renderTimeline();

        showMessage("Track deleted. Save your project.");
    };

    updatePlayers();
    updateEmpty();
    renderTimeline();

    return trackData;
}

function getPanLabel(value) {
    const pan = Number(value) || 0;

    if (pan === 0) return "Center";

    if (pan < 0) {
        return "L " + Math.round(Math.abs(pan) * 100) + "%";
    }

    return "R " + Math.round(pan * 100) + "%";
}


// =====================================
// ADD NEW TRACK
// =====================================

function addNewTrack(name = "New Track", blob = null) {
    if (!project) {
        showMessage("Project is still loading.");
        return null;
    }

    const track = {
        id: newId(),
        name,
        blob,
        volume: 1,
        pan: 0,
        muted: false,
        solo: false,
        fx: {
            reverbEnabled: false,
            reverbMix: 35,
            echoEnabled: false,
            echoTime: 0.3,
            echoMix: 30,

            eqBass: 0,
            eqMid: 0,
            eqTreble: 0,
            eqPreset: "flat",

            autoPitchEnabled: false,
            autoPitchKey: "C",
            autoPitchScale: "major",
            autoPitchAmount: 100,
            autoPitchSpeed: 50,
            autoPitchHumanize: 30,
            autoPitchMode: "natural"
        }
    };

    project.tracks.push(track);

    showTrack(track);
    selectTrack(track.id);

    showMessage("New track added. Save your project.");

    return track;
}


// =====================================
// ADD TRACK BUTTON
// =====================================

const addTrackBtn = $("addTrackBtn");

if (addTrackBtn) {
    addTrackBtn.addEventListener("click", () => {
        if (!project) {
            showMessage("Project is still loading.");
            return;
        }

        addNewTrack("Track " + (project.tracks.length + 1));
    });
}


// =====================================
// ADD SECTION BUTTON
// =====================================

const addSectionBtn = $("addSectionBtn");

if (addSectionBtn) {
    addSectionBtn.addEventListener("click", () => {
        if (!project) return;

        const sectionName = prompt(
            "Enter the new section name:",
            "New Section"
        );

        if (!sectionName || !sectionName.trim()) return;

        project.sections.push({
            id: newId(),
            name: sectionName.trim(),
            bars: 8
        });

        renderTimeline();

        showMessage("Section added. Save your project.");
    });
}


// =====================================
// TEMPO CONTROL
// =====================================

const tempoInput = $("tempoInput");

if (tempoInput) {
    tempoInput.addEventListener("change", () => {
        if (!project) return;

        let tempo = Number(tempoInput.value);

        if (!Number.isFinite(tempo)) {
            tempo = DEFAULT_BPM;
        }

        tempo = Math.max(40, Math.min(240, tempo));

        project.tempo = tempo;
        tempoInput.value = tempo;

        renderTimeline();

        showMessage("Tempo updated. Save your project.");
    });
}


// =====================================
// TIMER
// =====================================

function updateTimer() {
    if (!startTime || !$("timer")) return;

    const seconds = Math.floor(
        (Date.now() - startTime) / 1000
    );

    const minutes = Math.floor(seconds / 60);
    const remaining = seconds % 60;

    $("timer").textContent =
        String(minutes).padStart(2, "0") + ":" +
        String(remaining).padStart(2, "0");
}


// =====================================
// LIVE RECORDING WAVEFORM
// =====================================

function liveWave(canvas) {
    const data = new Uint8Array(analyser.fftSize);

    const history = [];
    let lastCanvasWidth = canvas.width;
    let lastDrawnX = -1;
    let currentPoint = null;

    function drawHistory(ctx) {
        ctx.clearRect(0, 0, canvas.width, canvas.height);
        ctx.fillStyle = "#70d7f5";

        history.forEach(point => {
            const h = Math.max(2, point.peak * 0.6);

            ctx.fillRect(
                point.x,
                (WAVE_HEIGHT - h) / 2,
                2,
                h
            );
        });
    }

    function draw() {
        if (
            !analyser ||
            !recorder ||
            recorder.state !== "recording"
        ) {
            return;
        }

        analyser.getByteTimeDomainData(data);

        let peak = 0;

        for (const value of data) {
            peak = Math.max(peak, Math.abs(value - 128));
        }

        const elapsed =
            (performance.now() - recordingStartedAt) / 1000;

        recordingElapsedSeconds = elapsed;

        const x = Math.floor(elapsed * PIXELS_PER_SECOND);

        if (x >= canvas.width - 48) {
            renderTimeline();
        }

        const ctx = canvas.getContext("2d");

        if (canvas.width !== lastCanvasWidth) {
            lastCanvasWidth = canvas.width;
            drawHistory(ctx);

            lastDrawnX = history.length
                ? history[history.length - 1].x
                : -1;
        }

        if (x !== lastDrawnX) {
            currentPoint = { x, peak };
            history.push(currentPoint);
            lastDrawnX = x;

            ctx.fillStyle = "#70d7f5";

            const h = Math.max(2, peak * 0.6);

            ctx.fillRect(
                x,
                (WAVE_HEIGHT - h) / 2,
                2,
                h
            );

        } else if (currentPoint && peak > currentPoint.peak) {
            currentPoint.peak = peak;

            const h = Math.max(2, peak * 0.6);

            ctx.fillStyle = "#70d7f5";

            ctx.fillRect(
                x,
                (WAVE_HEIGHT - h) / 2,
                2,
                h
            );
        }

        animation = requestAnimationFrame(draw);
    }

    draw();
}


// =====================================
// RECORD
// =====================================

const recordBtn = $("recordBtn");

if (recordBtn) {
    recordBtn.addEventListener("click", async () => {
        if (!project) {
            showMessage("Project is still loading.");
            return;
        }

        if (recorder && recorder.state === "recording") return;

        let targetTrack = project.tracks.find(
            track => track.id === selectedTrackId
        );

        if (!targetTrack) {
            targetTrack = addNewTrack(
                "Recording " + (project.tracks.length + 1)
            );
        }

        if (!targetTrack) return;

        const targetElements = trackElements.get(targetTrack.id);

        if (!targetElements) return;

        recordBtn.disabled = true;

        if ($("playBtn")) $("playBtn").disabled = true;

        try {
            if (!navigator.mediaDevices?.getUserMedia) {
                throw new Error("Microphone access is not available.");
            }

            stream = await navigator.mediaDevices.getUserMedia({
                audio: true
            });

            const AudioContextClass = getAudioContextClass();

            audioContext = new AudioContextClass();

            await audioContext.resume();

            const source =
                audioContext.createMediaStreamSource(stream);

            analyser = audioContext.createAnalyser();
            analyser.fftSize = 1024;

            source.connect(analyser);

            recorder = new MediaRecorder(stream);
            recordingTrack = targetTrack;

            const chunks = [];

            targetElements.row.classList.add("recording-track");

            selectTrack(targetTrack.id);

            seekPosition = 0;
            recordingElapsedSeconds = 0;
            updatePlayhead();

            recorder.ondataavailable = event => {
                if (event.data.size) chunks.push(event.data);
            };

            recorder.onstop = async () => {
                if (animation) {
                    cancelAnimationFrame(animation);
                    animation = null;
                }

                clearInterval(timerInterval);

                const blob = new Blob(chunks, {
                    type: recorder.mimeType || "audio/webm"
                });

                targetTrack.blob = blob;

                await createPlayer(targetTrack, targetElements);

                targetElements.row.classList.remove("recording-track");

                if (stream) {
                    stream.getTracks().forEach(track => track.stop());
                }

                if (
                    audioContext &&
                    audioContext.state !== "closed"
                ) {
                    await audioContext.close();
                }

                stream = null;
                audioContext = null;
                analyser = null;
                recordingTrack = null;
                startTime = null;
                recordingStartedAt = null;
                recordingElapsedSeconds = 0;

                recordBtn.disabled = false;

                if ($("stopBtn")) $("stopBtn").disabled = false;
                if ($("playBtn")) $("playBtn").disabled = false;

                renderTimeline();

                showMessage(
                    "Recording saved to " +
                    targetTrack.name +
                    ". Save your project."
                );
            };

            recorder.start();

            startTime = Date.now();
            recordingStartedAt = performance.now();

            if ($("timer")) $("timer").textContent = "00:00";

            timerInterval = setInterval(updateTimer, 250);

            if ($("stopBtn")) $("stopBtn").disabled = false;

            showMessage("Recording on " + targetTrack.name + "...");

            liveWave(targetElements.canvas);

        } catch (error) {
            console.error(error);

            if (stream) {
                stream.getTracks().forEach(track => track.stop());
            }

            if (
                audioContext &&
                audioContext.state !== "closed"
            ) {
                await audioContext.close();
            }

            targetElements.row.classList.remove("recording-track");

            stream = null;
            audioContext = null;
            analyser = null;
            recordingTrack = null;
            startTime = null;
            recordingStartedAt = null;
            recordingElapsedSeconds = 0;

            recordBtn.disabled = false;

            if ($("stopBtn")) $("stopBtn").disabled = false;
            if ($("playBtn")) $("playBtn").disabled = false;

            showMessage(
                "Could not start recording. Check microphone permission."
            );
        }
    });
}


// =====================================
// STOP
// =====================================

const stopBtn = $("stopBtn");

if (stopBtn) {
    stopBtn.addEventListener("click", () => {
        if (recorder && recorder.state === "recording") {
            recorder.stop();
        }

        players.forEach(audio => {
            audio.pause();
            audio.currentTime = 0;
        });

        seekPosition = 0;
        isSeeking = false;

        updatePlayhead();
        resetTrackMeters();

        if (playheadAnimation) {
            cancelAnimationFrame(playheadAnimation);
            playheadAnimation = null;
        }
    });
}


// =====================================
// PLAY
// =====================================

const playBtn = $("playBtn");

if (playBtn) {
    playBtn.addEventListener("click", async () => {
        if (!players.length) {
            showMessage("No audio to play.");
            return;
        }

        try {
            await resumePlaybackContext();

            updatePlayers();

            players.forEach(audio => {
                if (
                    Number.isFinite(audio.duration) &&
                    seekPosition >= audio.duration
                ) {
                    audio.pause();
                    return;
                }

                audio.currentTime = seekPosition;

                audio.play().catch(error => {
                    console.error(error);
                    showMessage("Playback failed.");
                });
            });

            if (!playheadAnimation) {
                playheadAnimation = requestAnimationFrame(
                    updatePlaybackPosition
                );
            }

        } catch (error) {
            console.error(error);
            showMessage("Could not start audio playback.");
        }
    });
}


// =====================================
// IMPORT AUDIO
// =====================================

const importBtn = $("importBtn");

if (importBtn) {
    importBtn.addEventListener("click", () => {
        $("audioFile").click();
    });
}

if ($("audioFile")) {
    $("audioFile").addEventListener("change", () => {
        const files = Array.from($("audioFile").files);

        if (files.length && project) {
            files.forEach(file => {
                addNewTrack(file.name, file);
            });

            showMessage(
                files.length +
                " audio file(s) imported. Save your project."
            );
        }

        $("audioFile").value = "";
    });
}


// =====================================
// LYRICS
// =====================================

if ($("lyricsBtn")) {
    $("lyricsBtn").addEventListener("click", () => {
        const panel = $("lyricsPanel");

        if (panel) panel.hidden = !panel.hidden;
    });
}

if ($("closeLyrics")) {
    $("closeLyrics").addEventListener("click", () => {
        if ($("lyricsPanel")) $("lyricsPanel").hidden = true;
    });
}

if ($("lyricsIncrease")) {
    $("lyricsIncrease").addEventListener("click", () => {
        fontSize = Math.min(36, fontSize + 2);

        if ($("lyrics")) {
            $("lyrics").style.fontSize = fontSize + "px";
        }
    });
}

if ($("lyricsDecrease")) {
    $("lyricsDecrease").addEventListener("click", () => {
        fontSize = Math.max(12, fontSize - 2);

        if ($("lyrics")) {
            $("lyrics").style.fontSize = fontSize + "px";
        }
    });
}


// =====================================
// FX MAIN BUTTON
// =====================================

if ($("effectsBtn")) {
    $("effectsBtn").addEventListener("click", event => {
        event.preventDefault();
        openFXPanel();
    });
}

if ($("closeFX")) {
    $("closeFX").addEventListener("click", closeFXPanel);
}


// =====================================
// FX NAVIGATION BUTTONS
// =====================================

if ($("openEQPanel")) {
    $("openEQPanel").addEventListener("click", openEQPanel);
}

if ($("openReverb")) {
    $("openReverb").addEventListener("click", openReverbPanel);
}

if ($("openEcho")) {
    $("openEcho").addEventListener("click", openEchoPanel);
}

if ($("closeEQ")) {
    $("closeEQ").addEventListener("click", closeFXPanel);
}

if ($("closeReverb")) {
    $("closeReverb").addEventListener("click", closeFXPanel);
}

if ($("closeEcho")) {
    $("closeEcho").addEventListener("click", closeFXPanel);
}

if ($("backToFX")) {
    $("backToFX").addEventListener("click", openFXPanel);
}

if ($("backFromReverb")) {
    $("backFromReverb").addEventListener("click", openFXPanel);
}

if ($("backFromEcho")) {
    $("backFromEcho").addEventListener("click", openFXPanel);
}


// =====================================
// REVERB & ECHO CONTROLS
// =====================================

[
    "reverbToggle",
    "reverbMix",
    "echoToggle",
    "echoTime",
    "echoMix"
].forEach(controlId => {
    const control = $(controlId);

    if (control) {
        control.addEventListener("input", updateSelectedTrackFX);
        control.addEventListener("change", updateSelectedTrackFX);
    }
});


// =====================================
// EQ SLIDERS
// =====================================

[
    "eqBass",
    "eqMid",
    "eqTreble"
].forEach(controlId => {
    const control = $(controlId);

    if (control) {
        control.addEventListener("input", () => {
            updateEQValue(controlId, control.value);
        });
    }
});


// =====================================
// EQ PRESETS
// =====================================

document.querySelectorAll("[data-eq-preset]").forEach(button => {
    button.addEventListener("click", () => {
        applyEQPreset(button.dataset.eqPreset);
    });
});

if ($("resetEQ")) {
    $("resetEQ").addEventListener("click", resetEQ);
}


// =====================================
// SAVE BUTTON
// =====================================

if ($("saveBtn")) {
    $("saveBtn").addEventListener("click", saveProject);
}


// =====================================
// RESIZE
// =====================================

window.addEventListener("resize", () => {
    renderTimeline();
});


// =====================================
// CLEANUP
// =====================================

window.addEventListener("beforeunload", () => {
    players.forEach(audio => audio.pause());

    trackElements.forEach(elements => {
        if (elements.objectURL) {
            URL.revokeObjectURL(elements.objectURL);
        }

        [
            "source",
            "panner",
            "gain",
            "analyser"
        ].forEach(key => {
            if (elements[key]) {
                try {
                    elements[key].disconnect();
                } catch (error) {
                    console.warn(error);
                }
            }
        });

        if (elements.fxNodes) {
            Object.values(elements.fxNodes).forEach(node => {
                if (node && typeof node.disconnect === "function") {
                    try {
                        node.disconnect();
                    } catch (error) {
                        console.warn(error);
                    }
                }
            });
        }
    });

    if (stream) {
        stream.getTracks().forEach(track => track.stop());
    }

    if (animation) {
        cancelAnimationFrame(animation);
    }

    if (playheadAnimation) {
        cancelAnimationFrame(playheadAnimation);
    }

    if (timerInterval) {
        clearInterval(timerInterval);
    }

    if (
        window.voxoraAudioContext &&
        window.voxoraAudioContext.state !== "closed"
    ) {
        window.voxoraAudioContext.close();
    }
});


// =====================================
// START
// =====================================

loadProject();
