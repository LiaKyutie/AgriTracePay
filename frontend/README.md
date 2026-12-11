# AgriTrace — Frontend

Plain HTML/CSS/JS single-page app (hash routing). No build step.

| File | Purpose |
|---|---|
| `index.html` | page shell |
| `style.css` | all styles (per-role accent colours, responsive) |
| `app.js` | all pages and API calls |
| `config.js` | `window.API_BASE`, the backend address |

## Run
- **With the backend (default):** start the backend (`cd ../backend && npm start`) and open http://localhost:3000. Leave `API_BASE = ''`.
- **Frontend on its own server:** set `API_BASE = 'http://localhost:3000'` in `config.js`, then serve this folder (e.g. VS Code Live Server on port 5500). In the backend set `CORS_ORIGIN=http://localhost:5500` and `SERVE_FRONTEND=false`.

## Working agreement
Only edit files inside `frontend/`. If you need a new or changed API endpoint, ask the backend developer.
