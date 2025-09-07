# Argon

Local, offline VS Code assistant powered by **Ollama**:
- **Vertical chat** with **strict fenced code bubbles**.
- **Single-line, snap-fast inline completion**.
- Lightweight repo index for relevant context.

## Requirements

- Ollama installed and running:
  - Default endpoint: `http://localhost:11434`
  - Pull at least one model, e.g.:
    ```bash
    ollama pull llama3.1
    ```
- VS Code 1.82+

## Build & Run

```bash
npm i
npm run build
# Press F5 in VS Code to launch the Extension Host
