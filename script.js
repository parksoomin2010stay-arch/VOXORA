
const sounds = ["Kick", "Snare", "Hi-Hat", "Clap"];
const sequencer = document.getElementById("sequencer");
const bpmInput = document.getElementById("bpm");

const patterns = [
    Array.from({ length: 16 }, (_, i) => i % 4 === 0),
    Array.from({ length: 16 }, (_, i) => i === 4 || i === 12),
    Array.from({ length: 16 }, (_, i) => i % 2 === 0),
    Array.from({ length: 16 }, (_, i) => i === 7 || i === 15)
];

let audio;
let timer = null;
let currentStep = 0;
let playing = false;

const pads = [];

sounds.forEach((sound, trackIndex) => {
    const track = document.createElement("div");
    track.className = "track";

    const name = document.createElement("span");
    name.className = "track-name";
    name.textContent = sound;
    track.appendChild(name);

    pads[trackIndex] = [];

    for (let i = 0; i < 16; i++) {
        const step = document.createElement("button");

        step.className = "step";
        step.classList.toggle("beat", i % 4 === 0);
        step.classList.toggle("active", patterns[trackIndex][i]);

        step.setAttribute("aria-label", sound + " step " + (i + 1));
        step.setAttribute("aria-pressed", patterns[trackIndex][i]);

        step.addEventListener("click", () => {
            patterns[trackIndex][i] = !patterns[trackIndex][i];

            step.classList.toggle("active", patterns[trackIndex][i]);
            step.setAttribute("aria-pressed", patterns[trackIndex][i]);
        });

        pads[trackIndex].push(step);
        track.appendChild(step);
    }

    sequencer.appendChild(track);
});

function playSound(type) {
    const now = audio.currentTime;
    const gain = audio.createGain();
    gain.connect(audio.destination);

    if (type === "Kick") {
        const osc = audio.createOscillator();

        osc.frequency.setValueAtTime(150, now);
        osc.frequency.exponentialRampToValueAtTime(45, now + 0.15);

        gain.gain.setValueAtTime(0.65, now);
        gain.gain.exponentialRampToValueAtTime(0.001, now + 0.2);

        osc.connect(gain);
        osc.start(now);
        osc.stop(now + 0.2);

        osc.onended = () => {
            osc.disconnect();
            gain.disconnect();
        };

        return;
    }

    const length = type === "Hi-Hat" ? 0.07 :
                   type === "Clap" ? 0.12 : 0.18;

    const buffer = audio.createBuffer(
        1, Math.floor(audio.sampleRate * length), audio.sampleRate
    );

    const data = buffer.getChannelData(0);

    for (let i = 0; i < data.length; i++) {
        data[i] = Math.random() * 2 - 1;
    }

    const noise = audio.createBufferSource();
    const filter = audio.createBiquadFilter();

    noise.buffer = buffer;
    filter.type = "highpass";
    filter.frequency.value = type === "Hi-Hat" ? 7000 :
                             type === "Clap" ? 2200 : 1200;

    gain.gain.setValueAtTime(0.25, now);
    gain.gain.exponentialRampToValueAtTime(0.001, now + length);

    noise.connect(filter);
    filter.connect(gain);

    noise.start(now);
    noise.stop(now + length);

    noise.onended = () => {
        noise.disconnect();
        filter.disconnect();
        gain.disconnect();
    };
}

function clearHighlight() {
    pads.flat().forEach(step => {
        step.classList.remove("current");
    });
}

function tick() {
    if (!playing) return;

    clearHighlight();

    sounds.forEach((sound, trackIndex) => {
        pads[trackIndex][currentStep].classList.add("current");

        if (patterns[trackIndex][currentStep]) {
            playSound(sound);
        }
    });

    currentStep = (currentStep + 1) % 16;

    const bpm = Math.min(200, Math.max(60, Number(bpmInput.value) || 120));

    timer = setTimeout(tick, 60000 / bpm / 4);
}

document.getElementById("play").addEventListener("click", async () => {
    if (playing) return;

    playing = true;

    try {
        if (!audio) {
            audio = new AudioContext();
        }

        await audio.resume();

        if (playing) tick();
    } catch (error) {
        playing = false;
        alert("Audio could not start in this browser.");
    }
});

document.getElementById("stop").addEventListener("click", () => {
    playing = false;
    clearTimeout(timer);
    timer = null;
    currentStep = 0;
    clearHighlight();
});

document.getElementById("clear").addEventListener("click", () => {
    patterns.forEach((pattern, trackIndex) => {
        pattern.fill(false);

        pads[trackIndex].forEach(step => {
            step.classList.remove("active");
            step.setAttribute("aria-pressed", "false");
        });
    });
});

bpmInput.addEventListener("change", () => {
    bpmInput.value = Math.min(
        200, Math.max(60, Number(bpmInput.value) || 120)
    );
});
