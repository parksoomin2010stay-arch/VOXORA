const mixerChannels = document.getElementById("mixerChannels");
const masterVolume = document.getElementById("masterVolume");
const masterValue = document.getElementById("masterValue");
const backToEditor = document.getElementById("backToEditor");

const projectId = new URLSearchParams(location.search).get("id");

let db;
let project;

if (!projectId) {
    mixerChannels.innerHTML =
        "<p class='empty-message'>No project selected. Open Mixer from your Editor.</p>";
} else {
    backToEditor.href = "editor.html?id=" + encodeURIComponent(projectId);
    openDatabase();
}

function openDatabase() {
    const request = indexedDB.open("VoxoraDB", 1);

    request.onsuccess = function () {
        db = request.result;
        loadProject();
    };

    request.onerror = function () {
        mixerChannels.innerHTML =
            "<p class='empty-message'>Could not open project database.</p>";
    };
}

function loadProject() {
    const transaction = db.transaction("projects", "readonly");
    const store = transaction.objectStore("projects");
    const request = store.get(projectId);

    request.onsuccess = function () {
        project = request.result;

        if (!project) {
            mixerChannels.innerHTML =
                "<p class='empty-message'>Project not found.</p>";
            return;
        }

        if (!Array.isArray(project.tracks)) {
            project.tracks = [];
        }

        if (typeof project.masterVolume !== "number") {
            project.masterVolume = 80;
        }

        masterVolume.value = project.masterVolume;
        masterValue.textContent = project.masterVolume + "%";

        renderTracks();
    };

    request.onerror = function () {
        mixerChannels.innerHTML =
            "<p class='empty-message'>Could not load your tracks.</p>";
    };
}

function saveProject() {
    return new Promise((resolve, reject) => {
        const transaction = db.transaction("projects", "readwrite");
        const store = transaction.objectStore("projects");

        store.put(project);

        transaction.oncomplete = () => resolve();
        transaction.onerror = () => reject(transaction.error);
        transaction.onabort = () => reject(transaction.error);
    });
}

function createLabel(text) {
    const label = document.createElement("label");
    label.textContent = text;
    return label;
}

function renderTracks() {
    mixerChannels.innerHTML = "";

    if (project.tracks.length === 0) {
        mixerChannels.innerHTML =
            "<p class='empty-message'>Your project has no audio tracks yet.</p>";
        return;
    }

    project.tracks.forEach((track, index) => {
        if (typeof track.volume !== "number") {
            track.volume = 1;
        }

        if (typeof track.pan !== "number") {
            track.pan = 0;
        }

        if (typeof track.muted !== "boolean") {
            track.muted = false;
        }

        if (typeof track.solo !== "boolean") {
            track.solo = false;
        }

        const channel = document.createElement("div");
        channel.className = "mixer-channel";

        const heading = document.createElement("h3");
        heading.textContent = track.name || "Track " + (index + 1);

        // Volume

        const volumeLabel = createLabel("Volume");

        const volumeSlider = document.createElement("input");
        volumeSlider.type = "range";
        volumeSlider.min = "0";
        volumeSlider.max = "100";
        volumeSlider.value = Math.round(track.volume * 100);

        const volumeText = document.createElement("span");
        volumeText.textContent = volumeSlider.value + "%";

        volumeSlider.addEventListener("input", () => {
            track.volume = Number(volumeSlider.value) / 100;
            volumeText.textContent = volumeSlider.value + "%";
        });

        volumeSlider.addEventListener("change", async () => {
            await saveProject();
        });

        // Pan

        const panLabel = createLabel("Pan");

        const panSlider = document.createElement("input");
        panSlider.type = "range";
        panSlider.min = "-100";
        panSlider.max = "100";
        panSlider.value = Math.round(track.pan * 100);

        const panText = document.createElement("span");

        function updatePanText() {
            const value = Number(panSlider.value);

            if (value === 0) {
                panText.textContent = "Center";
            } else if (value < 0) {
                panText.textContent = Math.abs(value) + "% Left";
            } else {
                panText.textContent = value + "% Right";
            }
        }

        updatePanText();

        panSlider.addEventListener("input", () => {
            track.pan = Number(panSlider.value) / 100;
            updatePanText();
        });

        panSlider.addEventListener("change", async () => {
            await saveProject();
        });

        // Mute and Solo

        const controls = document.createElement("div");
        controls.className = "mixer-controls";

        const muteButton = document.createElement("button");
        muteButton.type = "button";
        muteButton.textContent = track.muted ? "Unmute" : "Mute";
        muteButton.className = track.muted ? "active" : "";

        muteButton.addEventListener("click", async () => {
            track.muted = !track.muted;
            await saveProject();
            renderTracks();
        });

        const soloButton = document.createElement("button");
        soloButton.type = "button";
        soloButton.textContent = track.solo ? "Solo On" : "Solo";
        soloButton.className = track.solo ? "active" : "";

        soloButton.addEventListener("click", async () => {
            track.solo = !track.solo;
            await saveProject();
            renderTracks();
        });

        controls.append(muteButton, soloButton);

        channel.append(
            heading,
            volumeLabel,
            volumeSlider,
            volumeText,
            panLabel,
            panSlider,
            panText,
            controls
        );

        mixerChannels.appendChild(channel);
    });
}

// Master Volume

masterVolume.addEventListener("input", () => {
    if (!project) return;

    project.masterVolume = Number(masterVolume.value);
    masterValue.textContent = masterVolume.value + "%";
});

masterVolume.addEventListener("change", async () => {
    if (project) {
        await saveProject();
    }
});