# AgriTrace — Backend

Node.js 22.13+ · Express · SQLite (`node:sqlite`) · JWT auth · QR codes.

## Run
```
npm install
npm start        # http://localhost:3000
```
The database (`agritracepay.db`) and demo data are created on first run. Delete the file to reset. Photos are saved to `uploads/`. Both are git-ignored.

## Settings (environment variables, see `.env.example`)
| Variable | Default | Meaning |
|---|---|---|
| `PORT` | 3000 | server port |
| `JWT_SECRET` | dev secret | **set a long random value before real deployment** |
| `CORS_ORIGIN` | `*` | allowed frontend origin(s), comma-separated |
| `SERVE_FRONTEND` | true | `false` = API only |

## Working agreement
Only edit files inside `backend/`. If the frontend needs a change in what an endpoint returns, agree on it with the frontend developer first.
