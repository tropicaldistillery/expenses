# Tropical Distillery team expenses

Employees submit work expenses with a photo of the receipt and get paid back.
Each person has their own login and can see how much of their budget is left.
The admin approves or declines claims, marks them paid, and sees spending by
person and by category against each person's budget.

It's built the same way as the team merch store: Node 20.12+, no framework,
one Postgres database on Render.

## What everyone sees

**Employees** (`/expenses`)
- Submit an expense: amount, date, where, category, what it was for, and a
  receipt. They can take a photo on their phone or choose an image or PDF.
  Photos are shrunk before they upload.
- See their budget for the month, quarter or year: what's used, what's still
  waiting and what's left. They're warned before submitting something that
  goes over, but can still submit it.
- Follow each claim from waiting to approved to paid. They can change or
  withdraw a claim while it's waiting, and fix and resubmit a declined one.

**Admin** (`/admin`)

Admins are team members with **Admin** ticked in Team & budgets. They sign
in at `/admin` with their own email and password, and every approval and
payment is recorded under their name. Untick it and their admin access ends
at once; their own expenses keep working. Nobody can approve or pay their
own claims, or remove their own admin access. `ADMIN_PASSWORD` is the owner
login ("Use the owner password instead"), for setting up the first admins
and for getting back in.

- **To approve:** claims oldest first, with the receipt, and warnings for no
  receipt, a possible duplicate, over 90 days old, or over budget. Approve or
  decline one at a time or in bulk. Declining needs a reason, which is
  emailed to the employee.
- **To pay:** approved claims totalled per person. Mark them paid with a
  payment reference, and download a CSV for payroll.
- **Spending:** spending by person and by category for any period, with each
  person's budget.
- **All claims:** search, filter and download as CSV.
- **Team & budgets:** one editable table, a row per person: type a name,
  email, budget and period straight in, press **+ Add row** for someone new,
  then **Save**. Invite links go out for new people when the box is ticked.
  **More** on a row gives out a personal code or removes someone. To fill
  many rows at once, paste from a spreadsheet into any cell, or use
  **Import CSV**, one person per line:

      Jane Smith, jane@tropicaldistillery.com, 500, monthly
      luis@tropicaldistillery.com, 1500, quarterly
- **QuickBooks:** connect QuickBooks Online and choose which expense account
  each category is coded to. See below.

## The app on phones and computers

It's one app that works on both: the same address, logins and data.
Installed, it gets its own icon and opens in its own window without the
browser's address bar. No app store is involved.

- **iPhone / iPad:** open it in Safari, tap **Share**, then **Add to Home
  Screen**. A tip on the page shows this the first time.
- **Android:** open it in Chrome and tap **Install app** at the top of the
  page (or **Install** in Chrome's menu).
- **Mac / Windows:** open it in Chrome or Edge and click **Install app** at
  the top of the page, or the install icon in the address bar. It then
  opens from the Dock, Start menu or Launchpad. On a Mac in Safari, choose
  **File → Add to Dock**.

Long-pressing the icon (or right-clicking it on a computer) offers **New
expense** and **Approvals** shortcuts. With no connection it shows an
offline page; it never shows old claims or budgets.

## QuickBooks

Once it's connected, approved claims go to QuickBooks Online by themselves:

- **Approved** → a bill to the employee, set up as a vendor (matched by
  email, or made for them). It's dated the day of the expense, numbered with
  the claim number (`EX-1001`), coded to the account chosen for its category,
  and has the receipt attached.
- **Paid** → a bill payment from the account you choose under "Pay
  reimbursements from". Leave that off if payroll records the payments.
- **Declined, reopened or changed** → the bill is taken out, or replaced.
- Claims approved before "Send claims approved from" are left out, so
  nothing you've already entered by hand is doubled. It starts as the day
  you connect.

If something can't sync (say, a category with no account), it shows in the
QuickBooks tab and on the claim, with **Sync now** to retry once it's fixed.
Nothing in the app waits on QuickBooks.

To set it up:

1. Sign in at [developer.intuit.com](https://developer.intuit.com) with your
   QuickBooks login and create an app with the **Accounting** scope.
2. Under the app's **Keys & credentials**, add this redirect URI (for both
   Development and Production):
   `https://expenses.tropicaldistillery.com/api/admin/quickbooks/callback`,
   using your own `PUBLIC_URL` if it's different.
3. In Render, set `QBO_CLIENT_ID` and `QBO_CLIENT_SECRET` to the app's
   **Production** keys, and `PUBLIC_URL`. Intuit asks a few questions about
   the app before it gives Production keys. To try it on Intuit's sandbox
   company first, use the Development keys and set
   `QBO_ENVIRONMENT=sandbox`.
4. In the admin console open **QuickBooks → Connect to QuickBooks**, sign in
   and choose the company, then check the coding and save.

The QuickBooks sign-in tokens are stored encrypted with a key made from
`QBO_CLIENT_SECRET`. If you change the secret, connect again.

## Sign-in

Same as the merch store. The admin adds people and sends each an invite link
(it works once and lasts 14 days), and each person creates their own
password. Anyone who'd rather not wait for the email can use the personal
code shown in the admin console (e.g. `tropical-jane-4821`). A new invite
resets a forgotten password. Removing someone signs them out at once; their
claims stay.

## Running it locally

    cp .env.example .env    # set ADMIN_PASSWORD
    npm install
    npm start               # http://localhost:4200
    npm test

Without `DATABASE_URL`, data and receipts are kept in `./data`.

## Putting it online (Render)

1. In Render choose **New → Blueprint** and pick this repository.
   `render.yaml` creates the `tropical-expenses` web service and the
   `tropical-expenses-db` Postgres database. Receipts are stored in the
   database too.
2. When asked, enter `ADMIN_PASSWORD` (at least 12 characters).
3. Optional, under the service's **Environment**:
   - `RESEND_API_KEY`, `EXPENSE_EMAIL_FROM` (on a domain verified in Resend),
     `EXPENSE_EMAIL_TO` (who gets new-claim alerts) to turn on emails.
     You can reuse the merch store's Resend key.
   - `PUBLIC_URL`, e.g. `https://expenses.tropicaldistillery.com`, so links
     in emails work. QuickBooks needs it too.
   - `QBO_CLIENT_ID`, `QBO_CLIENT_SECRET` to turn on QuickBooks (see above).
4. To use your own domain, add it under the service's **Settings → Custom
   Domains** and add the CNAME record Render shows you.

Secrets live only in Render's Environment page, never in this repository.
