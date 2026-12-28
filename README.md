<div align="center">

<img src="./static/assets/hevideo-icon.svg" alt="HeVideo" width="96" />

# HeVideo

**English** · [简体中文](./README_zh.md)

</div>

HeVideo is an AI video editing workspace. Import one or more videos, review the dialogue and mood of each clip, then choose a style and plan your edit.

## Editing workflow

1. **Import footage.** Drag videos into the workspace. Each card summarizes the content, dialogue and potential uses for the footage.
2. **Plan the edit.** Choose a style, describe what to keep and set a target duration. Review shooting suggestions if you need more footage.
3. **Finish the video.** Check the selected clips and their order, add optional background music, then preview and export the result.

This modified version is for non-commercial use only. See the [original project attribution and changes](./NOTICE.md) and [license](./LICENSE).

## 🚀 Quick Start

Prefer AI-assisted setup? Give this repository to Codex, Claude Code, or Gemini and ask it to follow the [AI installation guide](docs/AI_INSTALL.md); Codex discovers the root [AGENTS.md](AGENTS.md) automatically.

Requires Linux x86_64 (or WSL2), Python 3.10–3.11, FFmpeg/ffprobe, curl, and a CJK font. On Debian/Ubuntu:

```bash
sudo apt-get update
sudo apt-get install -y ffmpeg curl fonts-wqy-zenhei
```

Install the complete CPU runtime and start HeVideo:

```bash
# Run from your existing HeVideo project directory

python3 -m venv .venv
source .venv/bin/activate
python3 -m pip install --upgrade pip
python3 -m pip install -r requirements-cpu.txt

# Recommended before the first person/content recognition task
python3 tools/prepare_recognition_models.py --data-root data
python3 tools/doctor.py --profile cpu

./start.sh
```

For an NVIDIA host with a compatible driver, install `requirements-gpu.txt` instead of `requirements-cpu.txt`, then run `python3 tools/doctor.py --profile cuda`.

### Models

* **VLM · Required** — understands frames, finds events, and refines shot boundaries.
* **LLM · Optional** — plans shot selection, ordering, and alternative edits; it can reuse the VLM.
* **Local multimodal stack · Included** — SenseVoice, OCR, visual/audio embeddings, and anonymous-person recognition; model weights are prepared locally or downloaded on first use.

Open the URL printed in the terminal. In **Settings**, configure the VLM and optionally a separate LLM, then upload a video and describe the edit you want.

---

## ⚙️ Deployment

### 🐳 Docker

```bash
# Run from your existing HeVideo project directory
cp .env.example .env
docker compose up --build
```

Open the URL printed in the terminal, then configure the vision and planning models in **Settings**.

### 🔧 Optional setup

- **NVIDIA GPU:** install `requirements-gpu.txt` for a native environment. For Docker, use `docker compose -f docker-compose.yml -f docker-compose.gpu.yml up --build` with NVIDIA Container Toolkit installed.
- **Local models:** SenseVoice weights download on first use; run `python3 tools/prepare_recognition_models.py --data-root data` to prepare person/content recognition assets.
- **Environment variables:** see [`.env.example`](./.env.example). Never commit `.env` or API keys.

## Remote deployment

Before enabling remote access, review the [configuration guide](./docs/CONFIGURATION.md) and configure a strong access token and an authenticated HTTPS reverse proxy.
