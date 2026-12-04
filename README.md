# pigallery2 + R2 auto-restore image

Derived from `bpatrik/pigallery2:3.8.0`. Entrypoint restores media from Cloudflare R2 on startup when `R2_*` env vars are set, then boots pigallery2.

## Altare deployment

- Image: `ghcr.io/darkest-x/pigallery2-r2:latest` (private registry login required)
- Data folder: `/app/data`
- Port: `80`
- Variables:

```
R2_ENDPOINT=https://40091aded6bd68a37b0d7551f1119c70.r2.cloudflarestorage.com
R2_ACCESS_KEY_ID=<key>
R2_SECRET_ACCESS_KEY=<secret>
```

- Bucket layout: `pigallery2/images`, `pigallery2/db`
- First boot with an empty volume copies bundled `config.json` (thumbnailSizes `[320]`) into `/app/data/config/config.json`.
