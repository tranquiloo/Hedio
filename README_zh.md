<div align="center">

<img src="./static/assets/hevideo-icon.svg" alt="HeVideo" width="96" />

# HeVideo

[English](./README.md) · **简体中文**

</div>

HeVideo 是一个 AI 视频剪辑工作台。导入一段或多段视频后，你可以先查看每段素材的内容、对白和情绪，再选择剪辑风格，生成剪辑方案并导出成片。

## 使用流程

1. **导入素材**。将视频拖入工作区，查看素材卡片中的内容摘要、对白和可用镜头建议。
2. **规划剪辑**。选择风格，描述想保留的内容和目标时长。需要补拍时，可以先查看拍摄建议。
3. **制作成片**。检查选中的片段和顺序，按需添加配乐，预览后导出视频。

本项目为修改版，仅限非商业用途。请参阅[原项目署名与修改说明](./NOTICE.md)和[许可证](./LICENSE)。

## 🚀 快速开始

也可以将仓库交给 Codex、Claude Code 或 Gemini，并让其按照 [AI 辅助安装指南](docs/AI_INSTALL.md) 自动检查、安装和验证；Codex 会自动读取根目录 [AGENTS.md](AGENTS.md)。

需要 Linux x86_64（Windows 可使用 WSL2）、Python 3.10–3.11、FFmpeg/ffprobe、curl 和中文字体。Debian/Ubuntu 可执行：

```bash
sudo apt-get update
sudo apt-get install -y ffmpeg curl fonts-wqy-zenhei
```

安装完整 CPU 运行环境并启动 HeVideo：

```bash
# 在已有的 HeVideo 项目目录中执行

python3 -m venv .venv
source .venv/bin/activate
python3 -m pip install --upgrade pip
python3 -m pip install -r requirements-cpu.txt

# 首次使用人物/内容识别前建议执行
python3 tools/prepare_recognition_models.py --data-root data
python3 tools/doctor.py --profile cpu

./start.sh
```

使用兼容驱动的 NVIDIA 主机时，将 `requirements-cpu.txt` 替换为 `requirements-gpu.txt`，安装后运行 `python3 tools/doctor.py --profile cuda`。

### 模型职责

* **VLM · 必需** — 理解画面、发现事件并精修镜头边界。
* **LLM · 可选** — 规划镜头取舍、顺序和不同成片方向；可以直接复用 VLM。
* **本地多模态能力 · 已包含** — SenseVoice、OCR、图文/声音向量和匿名人物识别；模型权重在本地准备或首次使用时下载。

打开终端输出的访问地址，在 **Settings** 中配置 VLM，并按需配置独立 LLM；然后上传视频并描述剪辑要求。

---

## ⚙️ 部署

### 🐳 Docker

```bash
# 在已有的 HeVideo 项目目录中执行
cp .env.example .env
docker compose up --build
```

打开终端实际输出的访问地址，然后在 **Settings** 中配置视觉模型和剪辑规划模型。

### 🔧 可选配置

- **NVIDIA GPU：** 原生环境安装 `requirements-gpu.txt`；Docker 环境安装 NVIDIA Container Toolkit 后，运行 `docker compose -f docker-compose.yml -f docker-compose.gpu.yml up --build`。
- **本地模型：** SenseVoice 权重会在首次使用时下载；运行 `python3 tools/prepare_recognition_models.py --data-root data` 可准备人物/内容识别资源。
- **环境变量：** 查看 [`.env.example`](./.env.example)。请勿提交 `.env` 或 API Key。

## 远程部署

如需远程访问，请先阅读[部署与配置说明](./docs/CONFIGURATION.md)，配置强访问令牌和带身份验证的 HTTPS 反向代理。
