# PujaLive

![CI](https://github.com/PainterB33/PujaLive/actions/workflows/ci.yml/badge.svg?branch=main)
[![Licencia: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](LICENSE)

Una plataforma de subastas "puja" en tiempo real: los usuarios publican
artículos, otros pujan en salas en vivo por Server-Sent Events, gana la puja
más alta y se paga una pequeña cuota de entrada. Hecha como proyecto de
portafolio — **cero dinero real**, solo sandbox de Stripe.

- **Demo en vivo:** https://pujalive.onrender.com
- **Vídeo demo:** [docs/evidence/demo.gif](docs/evidence/demo.gif) · guion: [docs/evidence/demo-script.md](docs/evidence/demo-script.md)
- **Docs:** [Arquitectura](ARCHITECTURE.md) · [ADRs](docs/adr) · [Evidencias](docs/evidence)
- **English:** [README.md](README.md)
- **Licencia:** [MIT](LICENSE)

> **v1.0** — todas las funcionalidades planificadas están implementadas:
> cuentas, publicación y listado de subastas, fotos, pujas consistentes,
> cierre automático, sala en vivo por SSE, pagos de prueba, modo demo,
> inscripciones con avisos por correo y en la app, y postores demo. Guion del
> vídeo demo: [docs/evidence/demo-script.md](docs/evidence/demo-script.md).

## Funcionalidades

- Despliegue de un solo origen: una imagen Docker sirve la API REST **y** el
  SPA de Angular (API bajo `/api`, *fallback* del SPA a `index.html`).
- `GET /api/health` → `{ status, db, time }` (usado como health check de Render).
- `GET /config.json` → configuración en runtime del frontend (`apiBaseUrl`),
  sin URLs en tiempo de compilación.
- Stream SSE de subasta `GET /api/auctions/:id/stream` (snapshot, `bid`,
  `status`, `viewers`, heartbeat) sobre el `SseHub` en memoria.
- **Sala en vivo:** marcador con precio/líder, cuenta atrás corregida por
  desfase de reloj desde `serverNow`, libro de las últimas 20 pujas, número
  de espectadores, indicador de conexión y formulario de puja autenticado con
  rechazos traducidos. `EventSource` reconecta solo y cada `snapshot`
  reemplaza el estado del cliente.
- Esquema de base de datos con Drizzle + migraciones SQL versionadas que se
  aplican al arrancar bajo un advisory lock de Postgres.
- i18n: Transloco con `es`/`en`, cambio de idioma en runtime, fuentes
  Barlow/IBM Plex autoalojadas (sin CDN, CSP `self`).
- Seguridad base: Helmet CSP, CORS con lista blanca y credenciales, control de
  `Origin` en métodos que mutan (defensa CSRF), variables de entorno
  validadas con Zod que fallan rápido.
- **Cuentas:** registro/login/logout/`me` con hash argon2id, sesiones
  opacas HttpOnly, alias únicos generados, límites de intentos por IP y por
  cuenta.
- **Subastas:** crear/editar/cancelar/listar/detalle con estado efectivo
  derivado, control de propiedad (edición solo programadas), filtros por
  texto/categoría/estado, paginación, `serverNow` para cuentas atrás
  corregidas.
- **Fotos:** subida multipart → pipeline `sharp` (detección de tipo real,
  ≤ 2 MB, ≤ 1280 px, WebP, EXIF eliminado) → puerto `PhotoStorage` con
  adaptadores `local` y `cloudinary`; `/uploads` solo se sirve en modo local.
- **Pujas:** `POST /api/auctions/:id/bids` — reglas de dominio puras (anti
  auto-puja, estado en vivo, monto mínimo, validación COP) evaluadas dentro
  de una única transacción `SELECT … FOR UPDATE` que serializa las pujas
  simultáneas; las aceptadas reciben `seq` contiguo, extienden el cierre +30 s
  dentro de los últimos 30 s, y publican eventos de dominio **tras el commit**
  por el puerto `EventPublisher`.
- **Cierre:** estado derivado + sweeper idempotente (`SWEEPER_INTERVAL_MS`,
  pasada inmediata al arrancar) que materializa `scheduled→live`, cierra
  subastas con ganador = último postor y un pago `pending` con vencimiento
  `closes_at + 24 h`, expira pagos vencidos y borra sesiones caducadas. Una
  puja tardía también finaliza la subasta y se rechaza `BID_TOO_LATE` aunque
  el sweeper esté parado.
- **Seguridad de pujas:** límite por usuario (20 pujas / 10 s por sesión),
  rechazos uniformes `{ error: { code } }` y registro de auditoría
  (`bid.accepted`/`bid.rejected` con ids, resultado y código, sin secretos)
  de cada intento.
- **Pagos:** `POST /api/auctions/:id/pay` (solo el ganador, `pending` y dentro
  de `due_at`) crea una sesión de Stripe Checkout alojada en COP — limitada a
  `due_at` para no sobrevivir a la ventana de 24 h — y devuelve la URL de
  redirección. `POST /api/webhooks/stripe` verifica la firma sobre el **cuerpo
  crudo**, registra el id del evento en `payment_events` (repeticiones = 200
  sin efecto) y solo entonces aplica `pending → paid` tras comprobar monto,
  moneda y metadatos. Los checkouts rechazados/abandonados quedan `pending` y
  reintentables; un proveedor falso (`PAYMENT_PROVIDER=fake`) alimenta el
  desarrollo local, las pruebas y el E2E, incluida una página de checkout
  simulada. El detalle de la subasta expone el estado del pago solo al ganador
  y al vendedor, con aviso visible de **"Dinero de prueba / Test money"**; la
  página de retorno solo lee una marca de la URL y nunca decide el estado del
  pago. Cada intento registra ids + motivo.
- **Modo demo:** `DEMO_MODE_ENABLED` habilita el acceso de invitado
  (`/auth/demo`), una subasta demo de un clic de 2 minutos y hasta tres
  postores demo que pujan el mínimo permitido cada pocos segundos por la misma
  ruta `PlaceBid` — ideal para la demo en vivo sin cuentas reales.
- **Inscripciones:** los usuarios se apuntan a subastas programadas
  (`POST/DELETE /api/auctions/:id/registration`, vista "Mis subastas"), ven un
  aviso en la app consultando cada ~30 s cuando un lote inscrito empieza en ≤
  10 minutos, y — una vez verificado su correo — un único correo de aviso de
  inicio (`email_sent_at` marca el éxito; los fallos nunca afectan a la
  subasta).
- **Correo:** enlace de verificación al registrarse (`/verify-email`, token de
  un solo uso, caduca a los 7 días) y avisos de inicio de subasta enviados por
  el puerto `EmailSender` — API REST de Brevo en la nube, consola en
  local/pruebas.
- **Accesibilidad:** landmarks semánticos, regiones `aria-live` para el precio
  en vivo, formularios etiquetados, controles operables con teclado, foco
  visible.
- Identidad visual "marcador" del frontend: tarjetas de lote tipo ticket, sala
  en vivo con cuenta atrás, páginas de auth, textos completos es/en.

Límites conocidos (planes gratuitos): Render suspende el servicio tras ~15 min
sin tráfico (arranque en frío hasta ~1 min), Neon escala a cero tras ~5 min, el
almacenamiento local de fotos es efímero en Render (`PHOTO_STORAGE=cloudinary`
en producción) y el hub SSE está en memoria, así que el backend corre como
**una sola instancia**.

## Stack tecnológico

| Capa               | Tecnología                                                       | Versión      | Para qué                                        | Por qué se eligió                                       |
| ------------------ | ---------------------------------------------------------------- | ------------ | ----------------------------------------------- | ------------------------------------------------------- |
| Lenguaje           | TypeScript estricto sobre Node.js                                | 6 / 5.9 · 26 | Backend + frontend + tooling                    | Tipado extremo a extremo, un solo runtime              |
| Framework backend  | Fastify                                                          | 5.12         | API HTTP, SSE, SPA estático                     | Rápido, schema-first, gran soporte TS                  |
| Validación         | Zod + fastify-type-provider-zod                                  | 4.6 / 7.0    | Payloads HTTP y variables de entorno            | Un solo lenguaje de esquemas para entradas y config    |
| Base de datos      | PostgreSQL                                                       | 17           | Registro del sistema                            | Datos relacionales, bloqueo de filas, `timestamptz`     |
| ORM / migraciones  | Drizzle ORM + drizzle-kit                                        | 0.45 / 0.31  | Consultas tipadas, migraciones SQL versionadas  | SQL primero, migraciones explícitas, runtime ligero    |
| Driver BD          | `pg`                                                             | 8.23         | Conectividad Postgres                           | Estándar, soporta `SELECT … FOR UPDATE`                |
| Hash de contraseñas| argon2                                                           | 0.45         | Almacenamiento de contraseñas                   | Resistente a memoria, mejor práctica actual            |
| Frontend           | Angular (standalone + signals)                                   | 21           | SPA                                             | Nivel empresarial, signals simplifican el estado       |
| i18n               | Transloco                                                        | 8.4          | Cambio es/en en runtime                         | Traducciones por HTTP, sin recompilar                   |
| Tiempo real        | SSE (`EventSource`)                                              | nativo       | Actualizaciones en vivo                         | Push unidireccional encaja con feeds de subasta; más simple que WS |
| Seguridad HTTP     | @fastify/helmet, @fastify/cors, @fastify/cookie, @fastify/static | —            | Cabeceras, CORS, cookies, SPA, rate limit       | Plugins Fastify probados                               |
| Fotos              | sharp + file-type + Cloudinary                                   | 0.35         | Validación/almacenamiento de subidas            | Plan gratis, sobrevive redespliegues                   |
| Pagos              | Stripe Checkout (modo prueba)                                    | 23.2         | Pago de la cuota de entrada                     | Checkout alojado = los datos de tarjeta nunca nos tocan|
| Correo             | API REST de Brevo                                                | v3           | Correo transaccional                            | Plan gratis, solo HTTPS (Render bloquea SMTP)           |
| Unitarias/integr.  | Vitest + Testcontainers                                          | 5.1 / 12.2   | Pruebas backend sobre Postgres real             | Rápidas, deterministas, sin mocks para la BD           |
| E2E                | Playwright                                                       | 1.65         | Prueba de flujo de subasta en navegador         | Verificación en navegador real                         |
| Calidad            | ESLint + Prettier + `tsc --noEmit`                               | —            | Lint/formato/typecheck                          | Forzado en CI                                           |
| Contenedores       | Docker multi-stage + Compose                                     | —            | Misma imagen en local y nube                    | Imagen final sin root, `compose up` lo ejecuta todo    |
| CI                 | GitHub Actions + Dependabot + gitleaks                           | —            | Lint, typecheck, tests, builds, escaneo secretos| Cada commit verificado, secretos analizados            |
| Despliegue         | Render (servicio web Docker)                                     | gratis       | Aloja API + SPA                                 | Un solo origen evita problemas de cookies en Safari    |
| BD en nube         | Neon                                                             | gratis       | Postgres gestionado                             | Postgres gratis que no caduca (el de Render sí)        |
| Almacenamiento     | Cloudinary                                                       | gratis       | Fotos de subastas                               | ≈ 25 créditos/mes gratis                                |
| Correo en nube     | Brevo                                                            | gratis       | Correo transaccional                            | ≈ 300 correos/día gratis                                |
| Pagos en nube      | Stripe                                                           | modo prueba  | Pagos sandbox                                   | Sin dinero real, flujo completo comprobable            |

## Servicios en la nube

Todo lo externo es un servicio de plan gratuito accedido por HTTPS — sin
puertos entrantes, sin SMTP, sin datos de tarjeta:

| Servicio    | Rol en PujaLive                                     | Notas del plan gratuito                          |
| ----------- | --------------------------------------------------- | ------------------------------------------------ |
| Render      | Aloja la imagen Docker única (API + SPA)            | Se duerme tras ~15 min sin tráfico; arranque en frío ≈ 1 min |
| Neon        | PostgreSQL gestionado (URL agrupada + URL directa)  | Escala a cero tras ~5 min sin actividad           |
| Cloudinary  | Almacenamiento de fotos (`CLOUDINARY_URL`)          | ≈ 25 créditos/mes                                 |
| Brevo       | Correo transaccional por API REST (`BREVO_API_KEY`) | ≈ 300 correos/día; el remitente debe validarse antes |
| Stripe      | Checkout alojado en **modo prueba**                 | Sin dinero real; webhook para confirmaciones      |

## Arquitectura y patrones

Arquitectura hexagonal ligera (`domain` → `application` → `infrastructure`),
forzada por `backend/test/architecture.test.ts` en CI. Ver
[ARCHITECTURE.md](ARCHITECTURE.md) para el panorama completo.

| Patrón                              | Dónde vive                                                | Por qué                                             |
| ----------------------------------- | --------------------------------------------------------- | --------------------------------------------------- |
| Hexagonal (puertos y adaptadores)   | `backend/src/{domain,application,infrastructure}`         | Reglas de negocio aisladas de frameworks/IO         |
| Composition root / DI manual        | `backend/src/main.ts`                                     | Cableado explícito, fakes fáciles en tests          |
| Casos de uso / servicios aplicación | `backend/src/application/`                                | Una clase por acción de usuario                     |
| Repositorio                         | `backend/src/infrastructure/db/`                          | Acceso a datos tras funciones que reciben una tx    |
| Adaptador (proveedores externos)    | `backend/src/infrastructure/{payments,email,photos,sse}` | Stripe/Brevo/Cloudinary/hub SSE intercambiables     |
| Dominio puro + objetos de valor     | `backend/src/domain/`                                     | Reglas RN-xx comprobables sin IO                    |
| Config por entorno (12-factor)      | `backend/src/config/env.ts`                               | El mismo artefacto corre en cualquier sitio; falla rápido |
| Dobles de prueba (fakes)            | `backend/test/`, `e2e/`, adaptadores fake                 | Tests deterministas, sin red                        |
| Hub pub/sub SSE                     | `backend/src/infrastructure/sse/sse-hub.ts`               | Difusión de eventos en vivo a clientes conectados   |
| Feature folders + signals           | `frontend/src/app/features/`, `core/`                     | Angular standalone, estado de UI con signals        |
| Design tokens autoalojados          | `frontend/src/styles/`                                    | Paleta/tipografía cerrada, sin CDN (CSP `self`)     |
| Eventos de dominio tras commit      | `backend/src/application/bids.ts`, `sweeper.ts`           | Los clientes nunca ven estado no confirmado         |
| Idempotencia por id de evento       | PK de `payment_events` + `application/payments.ts`        | Los reintentos de Stripe no duplican crédito        |
| Estado derivado + sweeper idempotente| `backend/src/application/sweeper.ts`                     | Un servidor que duerme igual cierra subastas bien   |
| Bloqueo pesimista de fila           | `SELECT … FOR UPDATE` en `infrastructure/db/bid-repository.ts` | Las pujas simultáneas se serializan seguro    |
| Tokens hasheados de un solo uso     | `email_verifications` + `application/verification.ts`     | Los enlaces de correo no se pueden replicar ni guardar en claro |
| Efectos secundarios best-effort     | `application/auction-notices.ts`, `demo-bots.ts`          | Correo/bots nunca bloquean ni rompen el flujo base  |

## Estructura del proyecto

```
backend/
  src/
    domain/               # Reglas puras + códigos de error (sin IO/framework)
    application/          # Casos de uso + puertos (auth, auctions, bids, payments,
                          # registrations, verification, auction-notices,
                          # demo-bots, sweeper)
    infrastructure/
      config/env.ts       # Validación Zod de env — falla rápido con mensajes claros
      db/                 # Esquema Drizzle, cliente, repositorios, migrador
      http/               # App Fastify: seguridad, CORS, origin check, SPA, rutas
      sse/                # Hub SSE en memoria + publicador de test recolector
      photos/             # Pipeline sharp + adaptadores local/Cloudinary
      payments/           # Gateway Stripe + gateway falso (tests/E2E/demo)
      email/              # Puerto EmailSender: adaptadores Brevo REST + consola
      clock/ security/    # Clock, RandomSource, argon2, tokens de sesión
    main.ts               # Composition root: migraciones → db → servicios → app
  drizzle/                # Migraciones SQL versionadas
  scripts/                # seed.ts (datos demo) + load-test.ts (sonda de latencia)
  test/                   # Vitest: unitarias, integración (Testcontainers), reglas de arquitectura
frontend/
  src/app/
    core/auth/            # Estado de sesión (cookie HttpOnly), guard
    core/config/          # Cargador de config en runtime (pide /config.json)
    core/format/          # Formato COP/fechas/cuenta atrás (es/en)
    core/http/            # Cliente API + interceptor de credenciales + sobre de error
    core/i18n/            # Configuración Transloco + servicio de idioma (es/en)
    features/
      auctions/           # Listado, sala en vivo (SSE + formulario de puja),
                          # crear/editar, "mis subastas", tarjeta de inscripción
      auth/               # Páginas de login, registro y verify-email
  public/i18n/            # Archivos de traducción es.json / en.json
e2e/                     # Prueba E2E de navegador (flujo de subasta)
Dockerfile                # Multi-stage: build front+back → runtime sin root
docker-compose.yml       # Postgres 17 + app, un comando lo ejecuta todo
.github/workflows/ci.yml  # gitleaks + lint, typecheck, tests, builds, E2E
.github/dependabot.yml    # Actualizaciones semanales de dependencias (cooldown 14 días)
docs/adr/                 # Registro de decisiones de arquitectura (5)
docs/evidence/            # Resultados medidos: concurrencia, latencia, resiliencia
```

## Cómo ejecutarlo

Requisitos: Docker Desktop (o Docker + plugin Compose).

```bash
docker compose up --build
```

Luego abre http://localhost:3000 — la app Angular carga el listado de
subastas. Regístrate (o usa el **login de invitado / "Explorar como
invitado"** — `DEMO_MODE_ENABLED` está activo en compose) para publicar
lotes. Datos demo con:

```bash
npm --prefix backend run seed   # 8 cuentas demo + 24 subastas, idempotente
```

`docker compose down` lo detiene; `down -v` también borra la BD **y** el
volumen de subidas locales (fotos).

Sin Docker: copia `.env.example` a `.env`, apunta `DATABASE_URL` a cualquier
Postgres y ejecuta `npm --prefix backend run dev` (API en :3000; también
sirve un SPA compilado si existe `backend/public/index.html`).

### Sondas de carga y resiliencia

```bash
cd backend
npm run load-test   # Latencia SSE: 50 clientes + pujas → docs/evidence/f3-rnf007-*
LOAD_TEST_TARGET=remote \
LOAD_TEST_BASE_URL=https://pujalive.onrender.com \
npm run load-test   # ejecución en nube: misma sonda, publicada sin umbral
npx vitest run test/resilience.test.ts   # reinicio a mitad de subasta → docs/evidence/f3-rnf008-*
```

`LOAD_TEST_CLIENTS`, `LOAD_TEST_BIDS` y `LOAD_TEST_BIDDER_SESSIONS` ajustan la
sonda; el modo local arranca su propio Postgres vía Testcontainers con
adaptadores falsos, mientras que `remote` registra usuarios desechables por la
API pública.

## Configuración

Todas las variables están documentadas en [.env.example](.env.example).
Obligatorias en producción: `NODE_ENV`, `DATABASE_URL`, `APP_BASE_URL`,
`PAYMENT_PROVIDER`, `EMAIL_PROVIDER`, `PHOTO_STORAGE`, `COOKIE_SECURE=true`.
Destacadas:

| Variable                                      | Obligatoria | Para qué                                                                    |
| --------------------------------------------- | ----------- | --------------------------------------------------------------------------- |
| `DATABASE_URL` / `MIGRATION_DATABASE_URL`     | sí / no     | Pool de la app (Neon agrupada) / URL directa para migraciones               |
| `APP_BASE_URL`                                | sí          | URL pública — controla Origin, enlaces de correo y retornos de pago         |
| `CORS_ALLOWED_ORIGINS`                        | no          | Lista blanca separada por comas; vacío = solo mismo origen                  |
| `PUBLIC_API_BASE_URL`                         | no          | Base de la API para el front vía `/config.json`; vacío = `/api`             |
| `COOKIE_SECURE` / `COOKIE_SAMESITE`           | prod / no   | `none` exige `Secure=true` o el arranque falla                              |
| `SESSION_TTL_HOURS`                           | no          | Duración de sesión (por defecto 168 h)                                      |
| `PAYMENT_PROVIDER`                            | sí          | `stripe` / `wompi` / `fake` (`fake` exige `ALLOW_FAKE_PAYMENTS` en prod)    |
| `STRIPE_SECRET_KEY` / `STRIPE_WEBHOOK_SECRET` | si `stripe` | Claves en modo prueba; secreto del webhook del panel                        |
| `PHOTO_STORAGE`                               | sí          | `cloudinary` / `local` (+ `LOCAL_UPLOAD_DIR` o `CLOUDINARY_URL`)            |
| `EMAIL_PROVIDER`                              | sí          | `brevo` / `console`                                                         |
| `BREVO_API_KEY` / `EMAIL_FROM`                | si `brevo`  | API key + un remitente ya validado en la cuenta de Brevo                    |
| `DEMO_MODE_ENABLED`                           | no          | Login de invitado, subasta demo y postores demo                             |
| `SWEEPER_INTERVAL_MS`                         | no          | Cadencia del sweeper de estado (por defecto 1000)                           |
| `TRUST_PROXY`                                 | no          | `true` tras el proxy de Render para IPs reales de cliente                   |

Combinaciones inválidas (variable faltante, `SameSite=none` sin `Secure`,
pagos fake en producción…) hacen que el servidor **se niegue a arrancar** con
un mensaje que nombra la variable.

## Pruebas

```bash
cd backend && npm test      # Vitest: validación de env, CORS, health, SPA,
                            # migraciones (Testcontainers), auth, subastas, pujas,
                            # sweeper, pagos, inscripciones, avisos de correo,
                            # postores demo
cd frontend && npm test     # Vitest vía builder de Angular
cd e2e && npm test          # Flujo de subasta en navegador (Playwright)
npm run lint && npm run typecheck   # forzado en CI para todos los paquetes
```

Aspectos cubiertos: casos límite de validación de variables de entorno, lista
blanca CORS + preflight + guarda CSRF de Origin, endpoint de salud, stream SSE,
hospedaje estático del SPA + fallback, migraciones Drizzle sobre un contenedor
Postgres real, reglas de dependencia hexagonal, flujos de auth
(registro/login/logout/me, flag demo, límites de intentos), CRUD de subastas
con autorización de propiedad/estado y validación de fotos (>2 MB, tipos
falsos, `photo_url` ajeno), el caso de uso PlaceBid (aceptar/rechazar,
materialización en vivo, finalización por cierre tardío), el sweeper de estado
(transiciones live/cierre, vencimiento de pago y sesión), la ruta de pujas
(auth, códigos de rechazo, 429 por usuario), el stream SSE (snapshot, `bid`,
`status`, `viewers`, payloads solo con alias), el flujo de pago extremo a
extremo sobre Postgres real (pay solo ganador, checkout falso alojado,
idempotencia del webhook firmado, desajuste de monto/moneda/metadatos,
reintento tras pago rechazado), el adaptador de Stripe (conversión a centavos
COP, recorte de `expires_at`, verificación de firma), inscripciones + avisos
de inicio, tokens de verificación de correo (un solo uso, caducidad) y avisos
de inicio (solo usuarios verificados, un correo cada uno, best effort),
postores demo (3 bots, pujas mínimas, tope de precio) y la sonda de
reinicio.

Evidencias no funcionales medidas:

- **Concurrencia:** 50 pujas simultáneas × 100 repeticiones, todos los
  invariantes cumplidos —
  [docs/evidence/f2-rnf006-concurrency.md](docs/evidence/f2-rnf006-concurrency.md).
- **Latencia:** 50 clientes SSE, p95 ≈ 40 ms local (< 1 s objetivo) —
  [docs/evidence/f3-rnf007-latency-local.json](docs/evidence/f3-rnf007-latency-local.json).
  Ejecución en la nube sobre Render: p95 ≈ 284 ms —
  [docs/evidence/f3-rnf007-latency-remote.json](docs/evidence/f3-rnf007-latency-remote.json).
- **Resiliencia:** reinicio del backend a mitad de subasta, pujas conservadas
  y clientes reconectados en ~200 ms (< 15 s) —
  [docs/evidence/f3-rnf008-resilience.md](docs/evidence/f3-rnf008-resilience.md).
- **Métricas de despliegue:**
  [docs/evidence/f0-deployment-metrics.md](docs/evidence/f0-deployment-metrics.md).

## Despliegue

La misma imagen Docker corre en local y en la nube; solo cambian las
variables de entorno.

- **Compute:** servicio web Docker gratuito en Render, health check
  `/api/health`. En vivo en https://pujalive.onrender.com.
- **Tiempo real:** el hub SSE está en memoria, así que mantén **una** instancia
  de Render. `EventSource` reconecta solo tras arranques en frío/reinicios y
  cada reconexión recibe un `snapshot` nuevo. `TRUST_PROXY=true` conserva las
  IPs reales para los límites de intentos.
- **Base de datos:** Neon Postgres gratuito — URL agrupada en `DATABASE_URL`,
  URL directa en `MIGRATION_DATABASE_URL` (los advisory locks no sobreviven a
  PgBouncer).
- **Fotos:** `PHOTO_STORAGE=cloudinary` + `CLOUDINARY_URL` (el disco local es
  efímero en Render).
- **Correo:** `EMAIL_PROVIDER=brevo` + `BREVO_API_KEY` + `EMAIL_FROM`. En el
  panel de Brevo valida primero la dirección remitente
  (**Senders, Domains & Dedicated IPs → Senders**) y luego configura la API
  key y el remitente en Render → Environment. `EMAIL_PROVIDER=console`
  imprime los correos en los logs para local/dev.
- **Pagos:** con `PAYMENT_PROVIDER=stripe`, crea un endpoint de webhook en el
  panel de Stripe (modo prueba): `https://<host>/api/webhooks/stripe`,
  eventos `checkout.session.completed` y
  `checkout.session.async_payment_failed`/`_succeeded`; copia su secreto de
  firma a `STRIPE_WEBHOOK_SECRET` junto con la `STRIPE_SECRET_KEY` de prueba.
  Las sesiones de checkout están limitadas a `due_at` del pago. Verifica con
  una tarjeta de prueba (`4242 4242 4242 4242`) y cierra el navegador antes
  del retorno — el webhook igualmente marca el pago `paid`.
- **Variables:** valores clave de producción: `NODE_ENV=production`,
  `TRUST_PROXY=true`, `COOKIE_SECURE=true`,
  `APP_BASE_URL=https://pujalive.onrender.com`, `DEMO_MODE_ENABLED=true`,
  `PHOTO_STORAGE=cloudinary`, `EMAIL_PROVIDER=brevo`. Para la demo pública
  mantén `PAYMENT_PROVIDER=fake` + `ALLOW_FAKE_PAYMENTS=true`.

Salvedades del plan gratuito: el servicio se duerme tras ~15 min sin tráfico
(la primera petición tarda hasta ~1 min), disco efímero (usa
`PHOTO_STORAGE=cloudinary` en producción), consultas frías de Neon tras ~5
min sin actividad. Métricas medidas:
[docs/evidence/f0-deployment-metrics.md](docs/evidence/f0-deployment-metrics.md).

## Seguridad

- Sesiones opacas en BD con cookies HttpOnly (hash de contraseñas argon2id) —
  sin JWT.
- Helmet CSP (`default-src 'self'`, sin plugins), CORS con lista blanca y
  credenciales.
- Control de `Origin`/`Referer` en cada petición que muta → 403
  `FORBIDDEN_ORIGIN`.
- Validación Zod en todas las entradas; consultas parametrizadas de Postgres
  vía Drizzle.
- Tokens de verificación y de sesión guardados solo como hash SHA-256; los
  enlaces de verificación son de un solo uso y caducan.
- La verificación de correo condiciona los correos de aviso de inicio; las
  cuentas y postores demo quedan excluidos del correo transaccional.
- Los datos de tarjeta nunca tocan nuestros servidores (Stripe Checkout
  alojado); firmas de webhook verificadas sobre el cuerpo crudo,
  idempotencia por id de evento, monto / moneda / metadatos reverificados
  antes de `pending → paid`.
- Límites de intentos en auth y pujas; `TRUST_PROXY` para IPs reales tras
  Render.
- Escaneo de secretos con gitleaks en CI; `.env*` ignorado por git; los logs
  redactan cookies, tokens, contraseñas y correos.
- El proveedor de pagos `fake` no puede activarse en producción salvo que se
  defina explícitamente `ALLOW_FAKE_PAYMENTS=true`.
- Revisión completa previa al lanzamiento (escaneo de secretos, auditorías,
  licencias):
  [docs/evidence/security-checklist.md](docs/evidence/security-checklist.md).

## Licencia y atribución

[MIT](LICENSE) © PujaLive contributors. Hecho con Angular, Fastify, Drizzle,
PostgreSQL/Neon, Render, Cloudinary, Brevo, Stripe (modo prueba), Transloco y
Vitest.
