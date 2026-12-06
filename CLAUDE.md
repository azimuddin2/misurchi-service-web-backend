# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

@AGENTS.md

AGENTS.md (imported above) holds the commands, module layout, and implementation conventions. The notes below cover what it does not: how the pieces fit together, and where the code differs from the README.

## Security warning: injected code in git history

Commits up to and including `4eb92c9` contain versions of `init` and `eslint.config.mjs` with about 31 KB of obfuscated JavaScript appended after a long run of whitespace. `node init` runs before `npm run dev`, `npm run build`, and `npm start`, and ESLint loads `eslint.config.mjs`, so those versions execute that code. The commit after `4eb92c9` replaces both files with clean copies (`init` is about 700 bytes, `eslint.config.mjs` about 1.3 KB).

- Do not check out, restore, or cherry-pick these two files from `4eb92c9` or earlier.
- After every pull or merge, and before running any npm script or ESLint, check that neither file has grown or gained a very long line. The payload has been pushed to this repository more than once (the commits titled "eslint file issue fix"), so it can arrive again from the remote.
- `.gitignore` lists `config.bat`, a file name associated with this infection. If that file, or any `.bat`, `.vbs`, or `.ps1` file, appears in the repository, treat it as part of the infection and tell the user.
- `eslint.config.mjs` still carries leftover scaffolding (`createRequire`, `var require`, `var module`) that the lint config does not need.

## Commands

- There are no tests, so `npm run build` (`tsc`, strict) is the only automated check besides `npm run lint`.
- `npm run dev` uses `ts-node-dev --transpile-only`, so it does not report type errors. Run the build to see them.

## Runtime shape

- Two ports. `src/server.ts` serves Express on `PORT` and starts Socket.IO separately on `SOCKET_PORT` (`io.listen`). The HTTP server passed to `initializeSocketIO` is never itself listened on.
- Services reach Socket.IO two ways: `global.socketio` (notification service) and `import { io } from '../../../server'` (message module). Follow whichever the neighboring code uses.
- Socket auth: the client sends the JWT as `handshake.auth.token` or a `token` header. Each socket joins a room named by the user's `_id`. Online users and socket maps are in-memory in `src/socket/state.ts`, so they only work with a single process.
- Notifications: `NotificationServices.insertNotificationIntoDB` saves the records and emits `notification::<receiverId>`. Use it instead of emitting directly.
- `startCronJobs` in `src/app/utils/cronJobs.ts` (daily subscription expiry) is defined but never called. Subscription expiry does not currently run.

## Request pipeline

A typical write route is `auth(...roles)` → multer upload → `parseData()` → `validateRequest(schema)` → controller.

- `auth` reads the raw access token from the `Authorization` header, with no `Bearer` prefix. It reloads the user and rejects deleted or blocked accounts.
- `req.user` is the JWT payload: `userId`, `name`, `email`, `role`, `image`, `vendorId`, `vendorEmail`, `permissions`, `teamRole`. Vendors and team members both carry `vendorId`, so scope vendor-owned data by `req.user.vendorId`, not `userId`.
- Roles are `vendor`, `user`, `admin`, `team_member`. Manager, Supervisor, and Team Member from the README are all the `team_member` role, told apart by `teamRole` and the `permissions` array. `checkPermission(...)` enforces `TPermission` values for team members and lets vendors and admins through.
- Multipart requests carry their JSON in a `data` form field. `parseData()` replaces `req.body` with the parsed value, so it must run after multer and before `validateRequest`.
- Zod schemas wrap the request: `z.object({ body: ..., files?, file?, cookies? })`. Query strings and route params are not validated by `validateRequest`.
- Uploads: most routes use multer `memoryStorage` and push to S3 through `src/app/utils/awsS3FileUploader.ts`. `src/app/middlewares/fileUpload.ts` is a disk-storage variant.
- List endpoints return `{ meta, result }` from the service; the controller passes them to `sendResponse` as `meta` and `data`.

## Domain map

- Route paths do not always match module names. `/services` is the `packages` module, `/sub-payments` is `subPayment`, and `/supports` is `support`.
- Some files break the naming pattern: `subPayment/sub-payment.*.ts` (model in `sub-payment.module.ts`, service in `sub-payment.services.ts`), `support/support.modal.ts`, `referral/referral.routes.ts`, `returnPolicy/returnPolicy.interfact.ts`.
- Money takes two paths:
  - `payment` handles order and booking payments. `PAYMENT_MODEL_TYPE` picks whether the reference is an Order or a Booking, and `payment.utils.ts` does the split.
  - `subPayment`, `subscription`, and `plan` handle vendor plan purchases. The Stripe webhook is `POST /api/v1/sub-payments/webhook`.
- Stripe calls go through the `StripeServices` class in `src/app/class/stripe.ts` (Connect accounts, payment intents, transfers, refunds, checkout sessions).
- The plan tier is stored as `'advance' | 'basic'` (`TSubscribed`), spelled "advance", not "advanced". It is derived from `plan.cost > 0`.
- Email goes out through Resend (`src/app/utils/sendEmail.ts`). Templates sit next to their module as `<module>.emailTemplates.ts`.
- `dayjs`, `luxon`, and `moment` are all in use. Match the library the file you are editing already uses.

## Where the code and README disagree

- Environment variable names: the code reads the keys in `src/app/config/index.ts` (`DATABASE_URL`, `SOCKET_PORT`, `STRIPE_API_KEY`, `STRIPE_API_SECRET`, `AWS_BUCKET`, `CURRENCY`, and so on). The README's list (`MONGODB_URI`, `STRIPE_SECRET_KEY`, `AWS_S3_BUCKET`, SMTP keys) is wrong. There is no `.env.example`.
- Commission: the README says 7.5% on Basic and 5% on Advanced. `calculateAmounts` in `payment.utils.ts` applies a flat 10% to the platform and 90% to the vendor.
- Socket code is in `src/socket/` (an index plus per-feature handlers), not `src/socket.ts`.
- `chalk` is imported in `src/server.ts` but is not listed in `package.json`. It resolves only as a transitive dependency.
- The Stripe webhook calls `constructEvent(req.body, ...)`, but `express.json()` is applied globally in `src/app.ts` and no raw-body parser is mounted for that route. Check signature verification before relying on webhook-driven behavior.
