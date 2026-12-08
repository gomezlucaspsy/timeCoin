# apps/web — marketplace TimeCoin

App Next.js 16 (App Router) del marketplace: publicaciones, auth con Clerk,
Postgres (Neon + Drizzle), imágenes en Vercel Blob y la wallet TimeCoin que
firma en el navegador y habla con `apps/blockchain-node`.

La arquitectura completa, las variables de entorno, las invariantes y cómo
contribuir están en el [README raíz](../../README.md). Antes de escribir código
de Next leé [`AGENTS.md`](./AGENTS.md): esta versión de Next tiene cambios que
rompen lo que conocés.

```bash
npm install
npm run dev        # http://localhost:3000
npm run lint
npx tsc --noEmit
npm run build
npm run db:push    # aplica lib/db/schema.ts a la base de datos
```
