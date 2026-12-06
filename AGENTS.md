# Agent Instructions

## Project

SmeVine is a TypeScript, Express 5, MongoDB/Mongoose backend for vendor and customer management, with Stripe, AWS S3, Socket.IO, Zod, and Node cron. Keep changes aligned with the domain overview and business rules in [README.md](README.md).

## Commands

- Install: `npm install`
- Development: `npm run dev`
- Build: `npm run build`
- Start compiled output: `npm start`
- Lint: `npm run lint`
- Auto-fix lint: `npm run lint:fix`
- Format source: `npm run prettier`
- Tests: no automated test suite is configured (`npm test` currently exits with an error)

Run `npm run build` after TypeScript changes. `npm run dev` and `npm start` execute `node init` before startup.

## Architecture

- Entry points: [src/server.ts](src/server.ts) starts MongoDB, HTTP, and Socket.IO; [src/app.ts](src/app.ts) configures Express and global middleware.
- API routes are mounted at `/api/v1` in [src/app/routes/index.ts](src/app/routes/index.ts).
- Features live in `src/app/modules/<feature>/` and normally use this split:
  - `<feature>.route.ts`: Express routes, authentication, and Zod validation
  - `<feature>.controller.ts`: request/response coordination with `catchAsync`
  - `<feature>.service.ts`: database and business logic
  - `<feature>.model.ts`: Mongoose schema and model
  - `<feature>.interface.ts`: TypeScript types
  - `<feature>.validation.ts`: Zod request schemas
  - `<feature>.constant.ts`: domain constants when needed

Add a new module route to `src/app/routes/index.ts` and place route middleware before the controller.

## Implementation Conventions

- Wrap controller handlers with `catchAsync` and return through `sendResponse`.
- Use Zod `validateRequest(...)` middleware for request bodies and supported file/cookie fields.
- Throw `AppError(statusCode, message)` for expected API errors. Do not duplicate global error handling.
- Put authentication behind `auth(...)` with the exact allowed roles, such as `auth('vendor', 'team_member')`.
- Keep Mongoose queries and domain mutations in services, not in routes or controllers.
- Use `QueryBuilder` and existing module constants for list/search/filter behavior instead of creating a separate query shape.
- Preserve soft-delete semantics: filter `isDeleted: false` where an entity is soft-deleted unless an explicit deleted-record workflow requires it.
- Keep Mongoose ObjectId, enum, status, and timezone validation explicit and consistent with the neighboring module.
- Reuse existing notification, email, Stripe, AWS S3, and Socket.IO helpers rather than introducing parallel integrations.
- Preserve current CommonJS and ES2016 TypeScript output settings.
- Do not print or commit secrets. Read environment configuration through [src/app/config/index.ts](src/app/config/index.ts), never from `.env` directly in application code.

## Validation and Changes

- Prefer the smallest module-local change; follow the established `<feature>.route/controller/service/model/interface/validation/constant` layout.
- When changing API behavior, add or adjust Zod validation and nearby route authorization together.
- Check TypeScript strict-mode errors with `npm run build`.
- Check lint with `npm run lint`; no test command is currently available.
- Do not overwrite unrelated dirty files. The worktree may contain user changes in configuration, package, or environment files.
