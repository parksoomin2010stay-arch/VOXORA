const dialog = document.getElementById("projectDialog");
const form = document.getElementById("projectForm");
const nameInput = document.getElementById("projectName");
const fileInput = document.getElementById("audioFile");
const projectList = document.getElementById("projectList");

const dbPromise = new Promise((resolve, reject) => {
    const request = indexedDB.open("VoxoraDB", 1);

    request.onupgradeneeded = () => {
        request.result.createObjectStore("projects", {
            keyPath: "id"
        });
    };

    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
});

async function saveProject(project) {
    const db = await dbPromise;

    return new Promise((resolve, reject) => {
        const tx = db.transaction("projects", "readwrite");
        tx.objectStore("projects").put(project);

        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(tx.error);
    });
}

async function getProjects() {
    const db = await dbPromise;

    return new Promise((resolve, reject) => {
        const request = db.transaction("projects")
            .objectStore("projects").getAll();

        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
    });
}

async function createProject(name, file = null) {
    const project = {
        id: crypto.randomUUID(),
        name: name,
        lyrics: "",
        tracks: [],
        date: Date.now()
    };

    if (file) {
        project.tracks.push({
            name: file.name,
            blob: file
        });
    }

    await saveProject(project);

    location.href = "editor.html?id=" + project.id;
}

document.getElementById("newProject").onclick = () => {
    nameInput.value = "";
    dialog.showModal();
};

document.getElementById("cancel").onclick = () => {
    dialog.close();
};

form.onsubmit = async (event) => {
    event.preventDefault();

    const name = nameInput.value.trim();

    if (name) {
        await createProject(name);
    }
};

document.getElementById("importProject").onclick = () => {
    fileInput.click();
};

fileInput.onchange = async () => {
    const file = fileInput.files[0];

    if (file) {
        await createProject(
            file.name.replace(/\.[^/.]+$/, ""),
            file
        );
    }
};

async function showProjects() {
    const projects = await getProjects();

    if (projects.length === 0) {
        projectList.textContent = "No projects yet.";
        return;
    }

    projects.sort((a, b) => b.date - a.date);

    projects.forEach(project => {
        const button = document.createElement("button");

        button.className = "option";
        button.textContent = project.name;

        button.onclick = () => {
            location.href = "editor.html?id=" + project.id;
        };

        projectList.appendChild(button);
    });
}

showProjects();