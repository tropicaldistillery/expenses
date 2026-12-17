# Tropical Distillery team expenses

Employees add work expenses through the month, each with a photo of the
receipt, and send one expense report a month. Each person has their own
login and can see how much of their budget is left. The admin approves or
declines the expenses, marks them paid, and sees spending by person and by
category against each person's budget. The rules follow the Tropical
Distillery T&E policy (effective January 1, 2027).

It's built the same way as the team merch store: Node 20.12+, no framework,
one Postgres database on Render.

## What everyone sees

**Employees** (`/expenses`)
- **One report a month.** Expenses added during the month go on that month's
  report as drafts. They can change or remove them until they press
  **Send report**, and then the whole report goes for approval at once.
- **Due the 5th.** A month's report is due on the 5th of the next month
  (December's on January 5). Late reports can still be sent for 30 days
  (until February 4). After that the month closes: nothing can be added to
  it or sent until an admin reopens it. Once sent, it closes again.
- **Starts with January 2027.** The first report is January 2027's (due
  February 5). Until January 1 the page says so and has no Add expense
  button, and nothing dated before January 1, 2027 can be added. Earlier
  months don't show unless someone already has expenses in them.
  `FIRST_REPORT_MONTH` changes the start (e.g. `2027-02`); set it empty to
  allow any month.
- **The policy's six categories:** Airfare, Lodging, Travel Meals, Ground
  Transportation, Account Support and Other Travel. The form asks for what
  each needs: the market (standard or high-cost) for lodging, meals and
  account support, the number of nights for lodging, and whether a flight is
  West Coast or over 4 hours. Account support also needs the account and
  venue, who attended, how many people, the objective, the result, the next
  action and a follow-up date. Any line can record written approval from
  Allie, Maurkice or Mike Pouncey.
- **Limit warnings as they type:** airfare over $500 ($650 long), every
  flight without approval, hotel over the nightly limit for the market and
  season, travel meals over $80/$100 a day, account support over $75/$150 a
  person, anything over $500 without approval, and no itemized receipt over
  $25. They can still add it; the admin sees the warnings.
- **Budgets:** what's used, what's not approved yet and what's left of their
  own T&E budget, usually for the year. They're warned when a line goes over.
- **State brand budgets:** pouring our brand in an account (rounds of our
  cocktail, a bottle for a staff tasting, featured-drink nights) goes under
  **Brand Pull-Through**, with the state and the account. It comes out of
  that state's brand budget for the month, not their T&E, and they see
  what's left in each of their states. Menus, POS and sponsorships aren't paid by reps, so they
  aren't here.
- Follow each expense to approved and paid, and fix and resubmit one that's
  declined.

**Admin** (`/admin`)

Admins are team members with **Admin** ticked in Team & budgets. They sign
in at `/admin` with their own email and password, and every approval and
payment is recorded under their name. Untick it and their admin access ends
at once; their own expenses keep working. Nobody can approve or pay their
own claims, or remove their own admin access. `ADMIN_PASSWORD` is the owner
login ("Use the owner password instead"), for setting up the first admins
and for getting back in.

- **To approve:** first, the reports that weren't sent on time, with
  **Reopen** for closed ones (any month can also be reopened for anyone).
  Then the expenses from sent reports, oldest first, each with its report
  month, a **Late** tag when sent late, the receipt, the policy details, and
  warnings: over a policy limit, no receipt, a possible duplicate, over 90
  days old, or over budget. Approve or
  decline one at a time or in bulk. Declining needs a reason, which is
  emailed to the employee.
- **To pay:** approved claims totalled per person. Mark them paid with a
  payment reference, and download a CSV for payroll.
- **Spending:** T&E by person, brand pull-through by state, and spending by
  category, for any period, beside each person's and each state's budget.
- **All claims:** search, filter and download as CSV.
- **Team & budgets:** one editable table, a row per person: type a name,
  email, budget and period straight in, press **+ Add row** for someone new,
  then **Save**. Invite links go out for new people when the box is ticked.
  **More** on a row gives out a personal code or removes someone. To fill
  many rows at once, paste from a spreadsheet into any cell, or use
  **Import CSV**, one person per line:

      Jane Smith, jane@tropicaldistillery.com, 6000, yearly
      luis@tropicaldistillery.com, 1500, quarterly

  A budget with no period is for the year. **States** on a row are the state
  brand budgets that person can charge (FL, GA); empty means any state.
- **State brand budgets** (under the team table): each month, load last
  month's cases sold by state (type them, or paste "state, cases" rows from a
  spreadsheet). Each state's budget for the month is $2 a case (the rate can
  be changed) of the month before's sales; unused budget doesn't carry over.
  Until last month's sales are loaded, reps can still add brand lines, and
  their cards say the budget isn't set yet.
- **QuickBooks:** connect QuickBooks Online and choose which expense account
  each category is coded to. See below.

## Receipt scanning

When someone adds a receipt photo or PDF, Claude reads it and fills in the
amount, date, where, category and, for hotels, the number of nights and the
market. It only fills fields they haven't typed in themselves, says what it
filled, and they check the form before adding the expense. Foreign-currency
receipts, future dates and anything that isn't a receipt are left blank
with a note.

To turn it on, create an API key at
[platform.claude.com](https://platform.claude.com) and set it in Render as
`ANTHROPIC_API_KEY`. Each receipt costs about one to two cents, billed to
that account. The receipt image goes to the Claude API to be read. Without
the key the form works as before.

## The app on phones and computers

**Get the app page:** `/app` (expenses.tropicaldistillery.com/app) shows the
install steps for the device it's opened on: Add to Home Screen on iPhone,
Install app on Android, a one-tap Install button where the browser offers
one, and a QR code on computers. Invite emails and the sign-in page link to
it.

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
- Expenses on a report that hasn't been sent never go to QuickBooks.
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
