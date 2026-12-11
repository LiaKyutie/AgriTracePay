# AgriTracePay (Phase 3-5 core)

Requires **Node.js 22.13 or newer** (built-in `node:sqlite`, no compiler needed).

1. `cd backend`
2. `npm install`
3. `npm start` → open http://localhost:3000 (the database and sample data are created automatically on first run)

On Windows you can also double-click `start.bat` in the root folder.

Folder layout:

```
AgriTrace/
├── frontend/   index.html, style.css, app.js, config.js   (frontend developer)
├── backend/    server.js, package.json, .env.example      (backend developer)
├── start.bat
└── README.md
```

By default the backend also serves the `frontend/` folder, so one `npm start` runs the whole system. To run them separately, see `frontend/README.md` and `backend/README.md`.
Delete `backend/agritracepay.db` to reset all data. Existing databases are upgraded automatically on start (new demo accounts are added, nothing is erased).
Camera scanning needs `localhost` or HTTPS and internet access (the scanner library loads on demand); typing the batch code always works.
Before any real deployment, set a secret: `JWT_SECRET=some-long-random-text npm start`.

## Sign up

On each role's sign-in page there is a **Create a … account** link for two roles:

- **Buyer:** full name, business or store name, email and a password (8+ characters). The wallet starts at 0.
- **Farmer / Fisherfolk:** full name, Farmer or Fisherfolk, barangay, mobile number and a 6-digit PIN.

After signing up the person is signed in right away. If a member with the same name and barangay was already registered by an officer, sign-up is refused and they are told to ask the officer to add their mobile number and PIN (this stops someone from taking over another member's records).

**Cooperative officer and Logistics handler accounts cannot be self-registered.** Those roles can register batches, move escrow money and record checkpoints, so they stay under the cooperative's control. Their sign-in page says so.

## How payment works (mock mPHP, no real pesos)

1. **Buyer tops up** the wallet (Buyer → *My wallet* → Top up) and chooses a **Pay with** method: GCash, Maya, Bank transfer or Cash at cooperative office. The method is only a label saved in the wallet history, with a reference number. No real GCash, Maya or bank account is connected and no real money moves. Test credits only.
2. **Buyer pays into escrow** for each batch (*Pay into escrow* on the batch page or queue). The amount is kg × rate and is held, not yet sent.
3. **Pickup starts** only after the payment is held: the handler cannot record a checkpoint on an unpaid batch. (To allow pickup first, set `REQUIRE_FUNDED_BEFORE_PICKUP = false` at the top of `backend/server.js`.)
4. **Buyer confirms receipt** → the escrow is released to the **cooperative wallet**.
5. **Officer pays the farmer/fisherfolk** (Officer → *Escrow wallet* → *Pay …* button). The farmer sees it under *My payments*.

Every movement is recorded in the `wallet_tx` table. Older databases are upgraded automatically: batches already in transit or delivered count as paid (opening test credit), and old unpaid batches become "Unpaid".

## Photos

- **Cooperative officer:** adds an optional *Product photo* when registering a batch, and can replace it on the batch page until pickup starts.
- **Buyer:** can add an optional *Receipt photo* of the goods received on the *Confirm receipt* screen.
- Handlers and farmers can view the photos of their own batches but cannot add them.
- Pictures are shrunk in the browser before upload and saved in the `uploads/` folder in `backend/uploads/` (only JPEG, PNG and WebP are accepted). Only the people tied to a batch can open its photos.

## Demo accounts (test network, mock mPHP token)

| Role | Sign in with | Password / PIN |
|---|---|---|
| Cooperative officer | officer@demo.agritracepay.test | officer123 |
| Logistics handler | HANDLER-DEMO-001 | handler123 |

**Buyers** (password `buyer123`; wallets start at 0, so top up first to pay an unpaid batch): buyer@ (Laguna Public Market) · kainato@ (Ka Inato Restaurant) · luz@ (Luzviminda Snack Store) · stall14@ (Market Stall #14) · rosa@ (Cabuyao Fresh Mart) · dado@ (Dado's Carinderia) · tonyo@ (Tonyo's Fish Stand) · nena@ (Sala Grocery) — all `@demo.agritracepay.test`.

**Farmers / Fisherfolk** (PIN `123456`; mobile can be typed as `0917…` or `+63917…`):

| Name | Type | Barangay | Mobile |
|---|---|---|---|
| Juan de la Cruz | Fisherfolk | Banay-banay | 0912 345 6781 |
| Elena Bautista | Farmer | San Isidro | 0912 345 6789 |
| Pedro Mercado | Fisherfolk | Niugan | 0912 345 6783 |
| Ricardo Sarmiento | Farmer | Gulod | 0912 345 6784 |
| Maria Santos | Farmer | Marinig | 0917 123 4501 |
| Roberto Dela Peña | Fisherfolk | Bigaa | 0917 123 4502 |
| Lorna Aquino | Farmer | Casile | 0917 123 4503 |
| Danilo Villanueva | Fisherfolk | Banlic | 0917 123 4504 |
| Teresita Manalo | Farmer | Pulo | 0917 123 4505 |
| Alfredo Navarro | Fisherfolk | Baclaran | 0917 123 4506 |
| Corazon Pascual | Farmer | Sala | 0917 123 4507 |
| Eduardo Macaraeg | Fisherfolk | Butong | 0917 123 4508 |

New members registered by an officer get their own account when the officer enters a mobile number **and** a 6-digit PIN.
