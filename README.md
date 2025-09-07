

* **Collapsible sections** using `<details><summary>…</summary>…</details>`
* **Callout bubbles** (GitHub-flavored Markdown) using `> [!NOTE]`, `> [!TIP]`, etc.
* **Checklist steps** with `- [ ]` task lists
* (Optional) **Badges** via shields.io



---

# README.md

# Argon VS Code Extension — First-Time Setup (Windows)

> \[!NOTE]
> This guide assumes a **fresh Windows PC**.
> Your zip path: `C:\Users\...\Desktop\argon_ext.zip`
> Repo: `https://github.com/AbdMoizKhan/Argon-VS-Code-extension.git`

[![Made with VS Code](https://img.shields.io/badge/Made%20for-VS%20Code-007ACC)](https://code.visualstudio.com/)
[![Node.js LTS](https://img.shields.io/badge/Node.js-LTS%2020%2B-339933)](https://nodejs.org/)
[![Java JDK](https://img.shields.io/badge/Java-JDK%2021-007396)](https://adoptium.net/)
[![Ollama](https://img.shields.io/badge/Ollama-Installed-000000)](https://ollama.com/)

---

## 🧭 Quick Checklist

* [ ] Install **Ollama**
* [ ] Check/pull a **model** (e.g., **llama3.1**)
* [ ] Install **Node.js LTS**
* [ ] Install **Java JDK 21**
* [ ] Install **Visual Studio Code**
* [ ] Extract/Clone the **repository**
* [ ] **Build** the extension with `npm`
* [ ] **Run** via **F5** or **Ctrl+Shift+P → Argon: Open Chat**

---

<details>
<summary><b>① Install Ollama</b></summary>

> \[!TIP]
> Ollama is the local LLM server the extension talks to.

1. Download & install: [https://ollama.com/download](https://ollama.com/download)
2. Verify in PowerShell:

   ```powershell
   ollama --version
   ```

</details>

<details>
<summary><b>② Check models & pull one (e.g., Llama 3.1 latest)</b></summary>

```powershell
ollama list
ollama pull llama3.1
# (Alternative coder model)
ollama pull qwen2.5-coder:7b
```

> \[!NOTE]
> If Ollama service isn’t running, start it:
>
> ```powershell
> ollama serve
> ```

</details>

<details>
<summary><b>③ Install Node.js (LTS 20+)</b></summary>

```powershell
winget install --id OpenJS.NodeJS.LTS -e --source winget
node -v
npm -v
```

</details>

<details>
<summary><b>④ Install Java (JDK 21)</b></summary>

```powershell
winget install --id EclipseAdoptium.Temurin.21.JDK -e --source winget
java -version
```

</details>

<details>
<summary><b>⑤ Install Visual Studio Code</b></summary>

```powershell
winget install --id Microsoft.VisualStudioCode -e --source winget
```

</details>

<details>
<summary><b>⑥ Get the repository on your machine</b></summary>

**Option A — Extract from your zip (as provided):**

```powershell
New-Item -ItemType Directory -Path "C:\Users\Abdul Moiz\Desktop\Argon-VS-Code-extension" -Force | Out-Null
Expand-Archive -LiteralPath "C:\Users\Abdul Moiz\Desktop\argon_ext.zip" `
               -DestinationPath "C:\Users\Abdul Moiz\Desktop\Argon-VS-Code-extension" `
               -Force
cd "C:\Users\Abdul Moiz\Desktop\Argon-VS-Code-extension"
```

**Option B — Clone from GitHub:**

```powershell
cd "C:\Users\Abdul Moiz\Desktop"
git clone https://github.com/AbdMoizKhan/Argon-VS-Code-extension.git
cd .\Argon-VS-Code-extension
```

</details>

<details>
<summary><b>⑦ Install dependencies & build the extension</b></summary>

```powershell
npm ci
npm run build
```

> \[!TIP]
> If `npm ci` fails, make sure Node.js LTS 20+ is installed and restart PowerShell.

</details>

<details>
<summary><b>⑧ Run the extension in VS Code</b></summary>

```powershell
code .
```

* Press **F5** to launch the **Extension Development Host**, or
* Press **Ctrl + Shift + P**, then type:

  ```
  >Argon: Open Chat
  ```

  and select it.

> \[!IMPORTANT]
> If **F5** doesn’t start the dev host, ensure you have a `.vscode/launch.json` with a “Run Extension” config.

</details>

---

## 🔧 Quick Commands (reference)

```powershell
# Ollama
ollama --version
ollama list
ollama pull llama3.1

# Build
npm ci
npm run build

# Run
code .
# then F5, or Ctrl+Shift+P → "Argon: Open Chat"
```

> \[!WARNING]
> If your firewall/proxy blocks `http://localhost:11434`, the extension can’t reach Ollama.

---

## ❓ Troubleshooting

* **No models** → `ollama pull llama3.1`
* **Ollama not running** → `ollama serve`
* **Java not found** → reopen PowerShell, then `java -version`
* **Build errors** → ensure Node LTS 20+, then `npm ci` again

---

### (Optional) Package a VSIX

```powershell
npx vsce package
# Install in VS Code: Extensions → … → Install from VSIX…
```

---

# End of README.md

---
