# 部署到公网（仅步骤，不执行；发布前须用户点头）

1. VPS 装 Docker + Compose，`git clone` 本仓并按需改 `docker-compose.yml` 端口。
2. `docker compose up -d --build`，确认 `bmd-demo` 为 healthy。
3. Caddy 反代 443：`demo.example.com { reverse_proxy 127.0.0.1:8080 }`（自动证书）。
4. 域名 A 记录指向 VPS；`curl https://demo.example.com/healthz` 返回 `{"ok":true,…}` 即通。
5. 演示服务无鉴权/无 TLS，建议加 Basic Auth 或 IP 白名单，演示完 `docker compose down`。
6. 备选：fly.io / Railway 用本仓 Dockerfile 一行部署（`DEMO_PORT=8080`、`DEMO_VAULT=/data/vault`）。
