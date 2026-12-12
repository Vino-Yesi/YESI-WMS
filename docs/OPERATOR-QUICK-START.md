# YESI-WMS Operator Quick Start

This guide covers first sign-in and the normal warehouse work cycle. Your
available screens depend on your assigned role and permissions.

## 1. Open the WMS and sign in

1. Open the WMS address provided by your administrator. Confirm the facility
   and tenant are the expected ones before entering operational data.
2. **First account on a fresh installation:** the sign-in page opens
   **First-Run Setup**. The requested admin identity is prefilled as username
   `vinoth` and e-mail `vinoth@yesi.ae`; confirm or change those values before
   creating the first administrator. Choose a unique username
   and a strong password. Passwords must be at least 10 characters and meet at
   least three of these groups: lowercase, uppercase, number, and symbol. Add
   an e-mail address if the account should receive e-mail sign-in codes. This
   one-time setup closes after the first administrator is created.
3. **Existing account:** enter your e-mail, Telegram handle, phone number, or
   username on the sign-in page and select **Get code**. Enter the six-digit
   code sent to the contact method linked to your account, then select
   **Verify & continue**. If your account has no usable code-delivery contact,
   choose **Sign in with username & password** instead.
4. On the password form, enter your username (or registered e-mail) and
   password. Choose the correct
   warehouse scope if the selector is shown, then select **Sign in**.
5. If prompted to rotate a first-run or legacy password, set and confirm a new
   password before continuing. There are no default production credentials;
   ask your administrator to provision or reset an account if you do not have
   a credential.

The password field is intentionally never pre-populated or seeded. The first
administrator must choose a private password during bootstrap. To use e-mail
codes in production, the administrator must configure the HTTPS OTP e-mail
relay (`VITE_OTP_EMAIL_RELAY_URL`) on the deployment; without it, use Telegram
codes or the username-and-password option.

## 2. Check your operating context

After sign-in, the **Operations Center** is the home page.

1. Check the warehouse code and synchronization status near the page heading.
   The dashboard reports one warehouse at a time.
2. Review pending sync items and any dead-letter or error indicator. Offline
   work is stored locally and queued for synchronization; report persistent
   errors to a supervisor or administrator.
3. Review low-stock, stockout forecast, pending-order, QC, and notification
   panels. Use the dashboard shortcuts or the left navigation to open the
   relevant work screen.

## 3. Receive and store inbound goods

1. Open **Inbound** (`/inbound`) and reconcile the delivery with its purchase
   order or manifest.
2. Scan or enter the received SKU and quantity. Record the required lot and
   expiry details, then submit the goods receipt.
3. Inspect any items routed to **QC Management** (`/qc`). A supervisor or
   administrator must release or scrap held stock when required.
4. Open **Putaway** (`/putaway`), scan the assigned destination bin, and
   confirm the move. Received goods are not available for order allocation
   until they pass the required checks and are put away.

## 4. Pick, pack, and dispatch orders

1. Open **Pick & Pack** (`/pick-pack`) or **Daily Instant Manual** (`/daily`)
   and select the order or wave assigned to you.
2. Follow the suggested pick sequence. Scan the expected bin and item, confirm
   quantities, and resolve any scan mismatch before continuing.
3. Pack and confirm the order in the work screen. Do not substitute inventory
   or bypass a blocked allocation; ask a supervisor to resolve shortages or
   holds.
4. Open **Shipping** (`/shipping`) to record the actual carrier and tracking
   information and dispatch the shipment. Use **Posting Tracker** (`/posting`)
   to capture proof of dispatch when required by your process.

## 5. Handle exceptions and finish the shift

- Use **Cycle Count** (`/cycle-count`) to complete assigned bin counts and
  report variances.
- Use **Replenishment** (`/replenishment`) for forward-pick refill tasks.
- Process customer returns through **Returns** (`/returns`) so restockable
  goods and quarantined goods remain correctly separated.
- Before leaving, return to the Operations Center and confirm the sync state.
  If the facility is offline, leave the device running and connected when
  possible so queued work can sync; escalate a persistent error or
  dead-letter item instead of repeatedly submitting the same operation.

Only use screens and actions granted to your role. For account access,
warehouse scope, blocked QC decisions, or sync errors you cannot resolve,
contact your WMS administrator or supervisor.
