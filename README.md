# TimeCoin

TimeCoin es un **marketplace P2P** (como Facebook Marketplace o Mercado Libre:
cualquier usuario publica y le vende directo a otro) que acepta pago en
**pesos argentinos**, en **TimeCoin**, o en ambos. Mercado principal: Argentina.

TimeCoin, la moneda, es un **clon real de Bitcoin** escrito desde cero:
proof-of-work SHA-256d, wallets secp256k1, ledger UTXO, halving de la
recompensa y el mismo algoritmo de ajuste de dificultad. Misma tokenomics que
Bitcoin (21.000.000 de supply máximo). No hay paridad con horas de trabajo ni
reserva financiera: "mejor respaldada" significa que tiene un desarrollador
real e identificable detrás (como Linux), no un creador anónimo. El whitepaper
que se sigue es `bitcoin_es.pdf`, en la raíz del repo.

> **Para IAs y colaboradores:** este README es la fuente de verdad sobre
> arquitectura. Leé la sección [Invariantes que no se pueden romper](#invariantes-que-no-se-pueden-romper)
> antes de tocar código, y [Cómo contribuir](#cómo-contribuir) antes de abrir un PR.

---

## Índice

1. [Arquitectura general](#arquitectura-general)
2. [Estructura del repo](#estructura-del-repo)
3. [El nodo blockchain (`apps/blockchain-node`)](#el-nodo-blockchain-appsblockchain-node)
4. [La app web (`apps/web`)](#la-app-web-appsweb)
5. [Flujos principales](#flujos-principales)
6. [Invariantes que no se pueden romper](#invariantes-que-no-se-pueden-romper)
7. [Correr localmente](#correr-localmente)
8. [Deploy](#deploy)
9. [Estado actual y qué falta](#estado-actual-y-qué-falta)
10. [Cómo contribuir](#cómo-contribuir)

---

## Arquitectura general

Son dos aplicaciones independientes que se hablan por HTTP. El navegador del
usuario es la tercera pieza importante: **las claves privadas viven solo ahí**.

```mermaid
flowchart LR
    subgraph Browser["Navegador del usuario (PWA)"]
        UI["Páginas Next.js<br/>/listings, /sell, /wallet"]
        Keys["Wallet en localStorage<br/>frase semilla BIP-39<br/>firma de transacciones"]
    end

    subgraph Vercel["Vercel — apps/web"]
        Next["Next.js 16 App Router<br/>Server Actions + proxy.ts"]
    end

    Clerk["Clerk<br/>(auth)"]
    Neon[("Neon Postgres<br/>tabla listings")]
    Blob[("Vercel Blob<br/>imágenes")]

    subgraph Fly["Fly.io — apps/blockchain-node"]
        Node["Nodo TimeCoin<br/>HTTP API + minería en worker thread"]
        Disk[("Volumen /data<br/>chain.json")]
    end

    UI --> Next
    Next --> Clerk
    Next --> Neon
    Next --> Blob
    Keys -- "fetch directo<br/>(NEXT_PUBLIC_TIMECOIN_NODE_URL)" --> Node
    Node --> Disk
```

Puntos clave:

- **El marketplace (listings) vive en Postgres.** El saldo de TimeCoin **no**:
  vive en la blockchain del nodo. No existe un ledger de TimeCoin en la base de
  datos.
- **La wallet habla con el nodo directamente desde el navegador**, no pasa por
  el servidor de Next.js. El nodo responde con CORS abierto.
- **El nodo nunca ve claves privadas.** Las transacciones se arman y firman en
  el navegador; el nodo solo verifica firmas y saldos.
- **El nodo no puede correr en Vercel Functions:** necesita un proceso de vida
  larga que tenga la cadena en memoria y escriba a disco. Por eso va en Fly.io.

---

## Estructura del repo

```
timeCoin/
├── apps/
│   ├── blockchain-node/       # El nodo TimeCoin (TypeScript, Node.js, sin framework)
│   │   ├── src/               # Núcleo del protocolo + servidor HTTP
│   │   ├── test/              # Tests vitest (bloques, cripto, cadena)
│   │   ├── Dockerfile, fly.toml
│   │   └── README.md          # Detalle del nodo y su API
│   └── web/                   # Marketplace PWA (Next.js 16, React 19, Tailwind 4)
│       ├── app/               # Rutas (App Router)
│       ├── components/        # Componentes cliente compartidos
│       ├── lib/
│       │   ├── db/            # Drizzle + Neon (schema y conexión)
│       │   ├── listings/      # Server Actions y queries de publicaciones
│       │   └── timecoin/      # Wallet del lado del cliente + cliente HTTP del nodo
│       ├── proxy.ts           # Middleware de Clerk (rutas protegidas)
│       └── public/            # manifest.json, sw.js (service worker), íconos
├── docs/
│   ├── security-and-resilience-roadmap.md  # Checklist de seguridad (leer antes de mergear)
│   └── economic-model.md                    # Modelo económico VIEJO, ya no aplica
├── legacy/rust-mvp/           # MVP original en Rust. Retirado, solo referencia. No tocar.
└── bitcoin_es.pdf             # Whitepaper de Bitcoin en español: la especificación a seguir
```

No hay workspace de npm/pnpm en la raíz: cada app tiene su propio
`package.json` y se instala por separado.

---

## El nodo blockchain (`apps/blockchain-node`)

Un nodo único, escrito en TypeScript sobre `node:http` sin framework. Usa solo
dos dependencias: `@noble/hashes` y `@noble/secp256k1` (librerías auditadas).

### Módulos

| Archivo | Responsabilidad |
|---|---|
| `src/constants.ts` | Parámetros del protocolo para cada red (`mainnet` / `devnet`). |
| `src/crypto.ts` | SHA-256d, hash160 (RIPEMD-160 ∘ SHA-256), Base58Check, claves secp256k1, firma y verificación, direcciones. |
| `src/transaction.ts` | Modelo de transacción UTXO, cálculo del txid, hash de firma, coinbase, verificación de firmas. |
| `src/merkle.ts` | Merkle root estilo Bitcoin (duplica el último nodo si el nivel es impar). |
| `src/difficulty.ts` | Conversión entre dificultad y target, chequeo de PoW, retarget con un tope de 4x. |
| `src/block.ts` | Header del bloque, hash del header, plantilla de bloque, loop de minería (búsqueda del nonce). |
| `src/blockchain.ts` | La clase `Blockchain`: la cadena, el set de UTXO (con un índice por dirección), el mempool (con límites en `MEMPOOL_POLICY`), la validación de bloques y transacciones, la regla de elección de fork, el supply. |
| `src/mine-worker.ts` + `src/mining-worker-client.ts` | Corren la minería en un `worker_thread` para no bloquear el event loop del servidor. |
| `src/persistence.ts` | Snapshot de la cadena a JSON con escritura atómica (archivo temporal + `rename`). Los `bigint` se serializan como `"123n"`. |
| `src/wallet.ts` | Utilidades de wallet del lado del nodo (las usan los tests). La wallet real está en `apps/web/lib/timecoin`. |
| `src/rate-limit.ts` | Token bucket por IP, en memoria y sin logs, para `/tx` y `/mine`. |
| `src/server.ts` | API HTTP, rate limiting, una sola minería a la vez, carga y guardado del snapshot, automine opcional. |

### Parámetros del protocolo

| Parámetro | `mainnet` (igual que Bitcoin) | `devnet` (por defecto, comprimido para pruebas) |
|---|---|---|
| Unidad mínima | 1 TIME = 10⁸ timeoshi | igual |
| Supply máximo | 21.000.000 TIME | igual |
| Recompensa inicial | 50 TIME | igual |
| Halving cada | 210.000 bloques | 64 bloques |
| Tiempo objetivo por bloque | 600 s | 5 s |
| Retarget cada | 2016 bloques | 16 bloques |
| Madurez de coinbase | 100 bloques | 5 bloques |
| Target de dificultad 1 | 2²²⁴ − 1 (~2³² hashes) | 2²⁴⁰ − 1 (~2¹⁶ hashes) |
| Anti-stall (dificultad mínima si no aparece un bloque en 2× el tiempo objetivo) | no | sí (como en testnet) |

La red se elige con `TIMECOIN_NETWORK`.

### Cómo funciona por dentro

**Direcciones.** `address = Base58Check(0x1e ‖ hash160(pubkey_comprimida))`.
Es la misma receta que una dirección P2PKH de Bitcoin, con otro byte de versión.

**Transacciones (modelo UTXO).** Cada input apunta a un output anterior
(`txId:outputIndex`) e incluye la pubkey y la firma. El txid y el hash de firma
son `sha256d(JSON.stringify({inputs:[{txId,outputIndex}], outputs:[{address, amount:string}], timestamp}))`.
Las firmas y las pubkeys **no** entran en el hash. Todas las inputs se firman
con la misma clave (por ahora solo hay transacciones de un único emisor). Para
validar una tx se chequea: que el `id` sea el hash de su contenido (si no,
una tx con un `id` ajeno pisaría UTXO de otro usuario), que cada UTXO exista y no esté gastado, que no haya
inputs duplicados, que las coinbase usadas estén maduras, que los outputs sean
positivos, que la suma de outputs no supere la de inputs, y que cada pubkey
corresponda a la dirección dueña del UTXO y su firma sea válida. El fee es
`inputs - outputs` (hoy siempre 0).

**Bloques.** El header tiene `{height, previousHash, merkleRoot, timestamp, difficulty, nonce}`
y su hash es `sha256d(JSON del header)`. Minar es probar nonces hasta que
`BigInt(hash) <= target`. Al validar un bloque se chequea: altura y
`previousHash`, que el hash recalculado coincida, que la dificultad sea la
esperada, que el hash cumpla el target, el merkle root, que haya exactamente
una coinbase, que sea la primera tx, que su input tenga `outputIndex` igual a
la altura y que su `id` corresponda a su contenido, que todas las tx sean válidas contra un set de UTXO simulado, y
que la coinbase no pague más que `recompensa + fees`.

**Recompensa.** `50 TIME >> floor(altura / halvingInterval)`. Pasados 64
halvings es 0.

**Dificultad.** Cada `difficultyAdjustmentIntervalBlocks` bloques se compara
el tiempo real de la época con el esperado y se escala la dificultad por esa
razón, con un límite de ×4 o ÷4. En devnet, los bloques minados por la regla
anti-stall se saltean al calcular el próximo retarget
(`lastNonExceptionDifficulty`).

**Elección de fork.** `replaceChainIfBetter` acepta una cadena candidata solo
si tiene **más trabajo acumulado** (no solo más bloques) y pasa una validación
completa desde el génesis. Hoy no se usa porque todavía no hay red P2P, pero ya
está lista.

**Rendimiento.** Validar un bloque o armar una plantilla usa una vista
copy-on-write del set de UTXO (`UtxoOverlay`), no una copia completa. Los
saldos usan el índice por dirección y el supply se mantiene como un total
acumulado. Así el costo de cada operación depende del tamaño del bloque o de
la wallet, no del tamaño de la cadena.

**Persistencia.** El snapshot se guarda después de cada bloque aceptado (las
tx no, porque el mempool no se guarda).
Al arrancar se carga con `loadTrustedChain` (no se re-verifica el PoW) y se
reconstruye el set de UTXO. El mempool no se persiste entre reinicios.

### API HTTP

| Método | Ruta | Qué hace |
|---|---|---|
| GET | `/status` | Red, altura, hash de la punta, dificultad, próxima recompensa, supply circulante y máximo, tamaño del mempool. |
| GET | `/balance/:address` | Saldo gastable más saldo `pending` (coinbase todavía inmadura) y en cuántos bloques madura. |
| GET | `/utxos/:address` | UTXOs gastables (excluye coinbase inmadura). |
| GET | `/chain?limit=20` | Últimos bloques (máximo 200). |
| GET | `/mempool` | Transacciones pendientes. |
| POST | `/tx` | Envía una tx ya firmada. Devuelve 202 si entra al mempool, 400 con el motivo si no y 429 si se pasó el límite por IP. |
| POST | `/mine` | `{minerAddress, maxAttempts?}`: mina un bloque (tope de 20M intentos). Devuelve 408 si no encuentra uno, 409 si ya hay otro bloque minándose y 429 si se pasó el límite por IP. |

Los montos viajan como **strings de enteros en timeoshi** (son `bigint`).

### Variables de entorno del nodo

`TIMECOIN_NETWORK` (`devnet`|`mainnet`), `PORT` (3001), `TIMECOIN_DATA_PATH`,
`TIMECOIN_AUTOMINE_MS` + `TIMECOIN_AUTOMINE_ADDRESS` (minado automático a
intervalos), `TIMECOIN_RATE_LIMIT_TX` / `TIMECOIN_RATE_LIMIT_MINE` (pedidos
por minuto por IP; por defecto 30 y 6; `0` los desactiva) y
`TIMECOIN_CLIENT_IP_HEADER` (header con la IP real que pone un proxy
confiable: `fly-client-ip` en Fly; sin proxy, dejarlo vacío).

---

## La app web (`apps/web`)

Next.js **16** con App Router, React 19 y Tailwind 4. **Ojo:** esta versión de
Next tiene cambios que rompen compatibilidad con lo que la mayoría de las IAs
aprendieron. Por ejemplo, el middleware se llama `proxy.ts` y exporta `proxy`.
Antes de escribir código de Next, leé `apps/web/AGENTS.md` y la documentación
incluida en `apps/web/node_modules/next/dist/docs/`.

### Rutas

| Ruta | Tipo | Qué hace |
|---|---|---|
| `/` | pública | Landing. |
| `/listings` | pública | Feed de publicaciones activas (grilla). |
| `/listings/[id]` | pública | Detalle de una publicación. |
| `/listings/[id]/edit` | dueño | Editar una publicación (Server Action `updateListing`). |
| `/listings/mine` | autenticada | Mis publicaciones. |
| `/sell` | protegida | Formulario para publicar (Server Action `createListing`, imágenes a Vercel Blob). |
| `/wallet` | protegida | Wallet TimeCoin (componente cliente). |
| `/sign-in`, `/sign-up` | pública | Clerk. |
| `/api/health` | pública | Health check de la base de datos. |

`proxy.ts` protege `/wallet`, `/sell`, `/orders` y `/api/economy`. Si no hay
sesión, redirige a sign-in (en las APIs devuelve 401).

### Capas

- **`lib/db/`**: Drizzle sobre `@neondatabase/serverless` (driver HTTP).
  `getDb()` crea la conexión de forma lazy. Hay una sola tabla, `listings`:
  `sellerId` (id de usuario de Clerk), `title`, `description`, `category`,
  `paymentMode` (`cash` | `timecoin` | `both`), `priceArs` (entero),
  `priceHours` (`numeric(18,8)`, precio en TimeCoin; el nombre es histórico),
  `images` (URLs de Blob), `status` (`active` | `paused` | `sold`) y timestamps.
  Para aplicar el schema: `npm run db:push`.
- **`lib/listings/`**: `actions.ts` tiene las Server Actions de crear, editar y
  borrar. Cada una verifica `auth()` y que el usuario sea el dueño, sube o
  borra imágenes en Blob y redirige. `queries.ts` tiene las lecturas y
  `categories.ts` la lista fija de categorías.
- **`lib/timecoin/`**: la wallet, que corre **solo en el navegador**.
  - `mnemonic.ts`: frase semilla BIP-39 (lista de palabras **en español**, 12
    palabras) con derivación BIP-32 en `m/44'/1776'/0'/0/0`.
  - `wallet.ts`: guarda la frase semilla en `localStorage`
    (`timecoin:wallet:v1`). Permite importar una frase o una clave hex
    (formato legacy). Hace la selección de monedas (las UTXO más viejas
    primero, con el vuelto a la propia dirección) y firma. Si el registro
    guardado está corrupto, **lanza un error en vez de generar una wallet
    nueva**, para no dejar fondos huérfanos.
  - `crypto.ts`, `transaction.ts`: **copias** de la lógica del nodo (ver
    invariantes).
  - `client.ts`: cliente HTTP del nodo (`NEXT_PUBLIC_TIMECOIN_NODE_URL`,
    `http://localhost:3001` por defecto).
- **`components/`**: `NavTabs` (Explorar/Publicar/Wallet), `ListingCard`,
  `DeleteListingButton`, `QrScanner` (escanea una dirección con la cámara
  usando `jsqr`) e `InstallQR` (QR para instalar la PWA).
- **PWA**: `public/manifest.json` y un service worker escrito a mano
  (`public/sw.js`) que nunca cachea `/api/*`.

### Auth (Clerk Core 3, `@clerk/nextjs` v7)

- Para mostrar contenido según la sesión usá `<Show when="signed-in">`.
  `<SignedIn>`, `<SignedOut>` y `<Protect>` ya no existen y tiran error.
- No uses `auth.protect()` solo en el middleware: devuelve 404 en vez de
  redirigir. Usá `redirectToSignIn()`, como hace `proxy.ts`.

---

## Flujos principales

### Publicar un artículo

```mermaid
sequenceDiagram
    participant U as Usuario
    participant N as Next.js (Server Action)
    participant C as Clerk
    participant B as Vercel Blob
    participant DB as Neon Postgres
    U->>N: POST formulario /sell
    N->>C: auth() → userId
    N->>B: put(imágenes)
    N->>DB: INSERT listings
    N-->>U: redirect /listings/:id?created=1
```

### Enviar TimeCoin

```mermaid
sequenceDiagram
    participant W as Wallet (navegador)
    participant Node as Nodo TimeCoin
    W->>Node: GET /utxos/:miDireccion
    Node-->>W: UTXOs gastables
    Note over W: selecciona UTXOs, arma outputs (destino + vuelto)<br/>firma con la clave privada local
    W->>Node: POST /tx (tx firmada)
    Note over Node: valida firmas, UTXOs, montos → mempool
    Node-->>W: 202 accepted
    Note over Node: la tx entra en el próximo bloque minado
```

### Minar

Desde `/wallet`, el botón "Minar bloque" llama a `POST /mine` con la dirección
del usuario. El nodo arma una plantilla con el mempool, busca el nonce en un
worker thread y agrega el bloque. La recompensa aparece primero como `pending`
y se puede gastar recién cuando madura la coinbase.

---

## Invariantes que no se pueden romper

1. **La serialización de transacciones tiene que ser idéntica en
   `apps/web/lib/timecoin/transaction.ts` y en
   `apps/blockchain-node/src/transaction.ts`** (mismo orden de claves en el
   JSON, montos como string). Lo mismo vale para `crypto.ts` (byte de versión
   `0x1e`, Base58Check, firma compacta). Si cambiás una y no la otra, las
   firmas hechas en el navegador dejan de verificar en el nodo. Hoy el código
   está duplicado a propósito (no hay un paquete compartido). Lo mismo con el
   máximo de inputs por tx (`MEMPOOL_POLICY` en el nodo y
   `MAX_INPUTS_PER_TX` en `apps/web/lib/timecoin/wallet.ts`).
2. **La clave privada nunca sale del navegador.** Ningún endpoint, Server
   Action ni log puede recibirla ni guardarla.
3. **Los montos siempre son `bigint` en timeoshi.** Nunca uses `number` ni
   decimales para valores on-chain. En JSON viajan como string.
4. **La tokenomics es la de Bitcoin.** No la cambies ni vuelvas al modelo de
   "1 hora de trabajo = 1 TimeCoin" (ese modelo, junto con
   `docs/economic-model.md` y `legacy/`, está retirado).
5. **No implementes criptografía propia.** Usá solo `@noble/*` y `@scure/*`
   (SHA-256, secp256k1, BIP-39/32). Ver
   `docs/security-and-resilience-roadmap.md`.
6. **Las reglas de consenso** (validación de bloques y transacciones,
   dificultad, recompensa) solo se cambian con tests nuevos. Cambiarlas
   invalida la cadena que ya está guardada.
7. **El código de wallet nunca debe sobrescribir en silencio una wallet
   guardada.**
8. **Evitá cuellos de botella O(cadena).** Nada que corra en cada request o
   cada bloque debe recorrer toda la cadena ni copiar todo el set de UTXO. Usá
   el índice por dirección, `UtxoOverlay` y los totales acumulados.

---

## Correr localmente

Requisitos: Node 22 o superior (en producción se usa 24).

```bash
# 1. Nodo (devnet por defecto)
cd apps/blockchain-node
npm install
npm run dev          # http://localhost:3001
npm test             # tests vitest
npm run typecheck

# 2. App web
cd apps/web
npm install
# crear apps/web/.env.local (ver abajo)
npm run db:push      # aplica el schema a Postgres
npm run dev          # http://localhost:3000
npm run build        # verificación más confiable que `dev` en Windows/OneDrive
```

Variables de `apps/web/.env.local`:

| Variable | Para qué |
|---|---|
| `DATABASE_URL` | Conexión a Neon Postgres. |
| `NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY`, `CLERK_SECRET_KEY` | Clerk. |
| `NEXT_PUBLIC_CLERK_SIGN_IN_URL=/sign-in`, `NEXT_PUBLIC_CLERK_SIGN_UP_URL=/sign-up` | Rutas de Clerk. |
| `BLOB_READ_WRITE_TOKEN` | Subida de imágenes a Vercel Blob. |
| `NEXT_PUBLIC_TIMECOIN_NODE_URL` | URL del nodo (por defecto `http://localhost:3001`). |

Si el proyecto está vinculado a Vercel, `vercel env pull apps/web/.env.local`
las trae todas.

---

## Deploy

- **`apps/web` → Vercel.** El Root Directory del proyecto es `apps/web`.
  `vercel deploy` se corre **desde la raíz del monorepo**, no desde
  `apps/web` (si no, Vercel busca `apps/web/apps/web`).
- **`apps/blockchain-node` → Fly.io** (`fly.toml`: app `timecoin-node`,
  región `gru`, volumen `timecoin_data` montado en `/data`, una máquina que
  siempre está prendida). El deploy hoy es manual con `flyctl deploy` desde
  `apps/blockchain-node`. En Vercel, `NEXT_PUBLIC_TIMECOIN_NODE_URL` tiene que
  apuntar a la URL pública del nodo.

---

## Estado actual y qué falta

**Hecho:**

- Nodo con PoW, UTXO, halving, retarget, minería en worker thread y snapshot
  atómico.
- Endurecimiento del nodo: verificación de txid y de la coinbase, rate
  limiting por IP, tope de mempool y una sola minería a la vez.
- CI en GitHub Actions (`.github/workflows/ci.yml`): typecheck y tests del
  nodo, typecheck y lint de web.
- Wallet con frase semilla en español, envío, minado, escaneo de QR y saldo
  pending.
- Publicaciones: crear, ver, editar, borrar, "mis publicaciones" y feed
  público.
- PWA instalable con QR.
- Auth con Clerk.

**Pendiente** (más o menos en orden de prioridad; el detalle de seguridad está
en `docs/security-and-resilience-roadmap.md`):

- Operación del nodo: backups del `chain.json` fuera de Fly, monitoreo
  externo, deploy automático a Fly desde CI y `next build` en CI.
- Escalar la persistencia: hoy cada bloque reescribe el `chain.json` entero.
  Sirve con bloques cada 10 minutos, pero a largo plazo conviene un formato
  append-only (un archivo por bloque o SQLite).
- Mensajes de error del nodo en español, o traducidos en
  `apps/web/lib/timecoin/client.ts`.
- Conectar el marketplace con la cadena: hoy el precio en TimeCoin
  (`priceHours`) de una publicación no se cruza con ningún pago on-chain. Falta
  el checkout (la idea es una orden que registre el txid y espere
  confirmaciones).
- Checkout en pesos con **Mercado Pago**, detrás de una interfaz
  `PaymentProvider`. Stripe vendría después, como segundo proveedor.
- Envíos detrás de una interfaz `ShippingProvider`, empezando por un modo
  manual.
- Búsqueda y filtros por categoría en el feed, y transiciones de estado
  (`paused` / `sold`).
- Red P2P entre nodos (gossip) usando `replaceChainIfBetter`, y un mercado de
  fees.
- Privacidad: derivar una dirección nueva por cada recepción (en vez de reusar
  `.../0/0`).

---

## Cómo contribuir

1. Trabajá en una rama, no directo en `main`, y abrí un PR. El CI tiene que
   pasar.
2. **Si tocás `apps/blockchain-node/**`:** corré `npm test` y
   `npm run typecheck`, agregá tests para cualquier cambio de consenso y
   repasá la sección P0 de `docs/security-and-resilience-roadmap.md`.
3. **Si tocás `apps/web/**`:** corré `npm run build` y `npm run lint`. Leé la
   documentación de Next 16 incluida en el paquete antes de usar sus APIs y
   respetá las reglas de Clerk de más arriba.
4. **Si tocás `transaction.ts` o `crypto.ts`** en una de las dos apps,
   aplicá el mismo cambio en la otra (invariante 1).
5. La UI y los mensajes al usuario van en **español rioplatense** (vos,
   tenés). Los comentarios de código pueden ir en inglés o en español.
6. No edites `legacy/` ni uses `docs/economic-model.md` como especificación:
   la especificación es `bitcoin_es.pdf`.
7. Cuando resuelvas un ítem del roadmap de seguridad, marcalo como `- [x]`
   en el mismo PR.
