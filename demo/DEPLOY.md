# 部署到公网（仅步骤，不执行；发布前须用户点头）

1. VPS 装 Docker + Compose，`git clone` 本仓并按需改 `docker-compose.yml` 端口。
2. `docker compose up -d --build`，确认 `bmd-demo` 为 healthy。
3. Caddy 反代 443：`demo.example.com { reverse_proxy 127.0.0.1:8080 }`（自动证书）。
4. 域名 A 记录指向 VPS；`curl https://demo.example.com/healthz` 返回 `{"ok":true,…}` 即通。
5. 演示服务无鉴权/无 TLS，建议加 Basic Auth 或 IP 白名单，演示完 `docker compose down`。
6. 备选：fly.io / Railway 用本仓 Dockerfile 一行部署（`DEMO_PORT=8080`、`DEMO_VAULT=/data/vault`）。

## 构建机网络受限时

- 模型下载：`docker compose build` 时传 `HF_ENDPOINT=https://hf-mirror.com`（默认仍是 huggingface.co）。
- npm 源：传 `NPM_REGISTRY=https://registry.npmmirror.com`（默认仍是 registry.npmjs.org，锁文件校验不变）。
- 大文件仍被中断时，可在网络稳定的机器上准备离线种子：把 `~/.cache/huggingface/Xenova/multilingual-e5-small` 复制到 `demo/.model-cache/Xenova/`。构建时 Dockerfile 检测到该目录会直接拷入镜像并跳过下载；该目录已被 `.gitignore` 忽略，不入库。因此干净 clone 里没有离线种子，默认会在构建期下载约 130 MB；只有按上述步骤准备过种子的构建机才免下载。
