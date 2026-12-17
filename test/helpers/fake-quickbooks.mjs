import assert from "node:assert/strict";

/** A small stand-in for QuickBooks Online, enough for the sync's calls. */

export const JPEG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.from("receipt-bytes-here"), Buffer.alloc(64, 3)]);

export function fakeQuickBooks() {
  const qb = {
    accessToken: "access-1",
    refreshCount: 0,
    expireNextCall: false,
    vendors: [{ Id: "50", DisplayName: "Luis Perez", PrimaryEmailAddr: { Address: "someone.else@td.com" }, Active: true }],
    // "Luis Perez" is taken as a vendor name, by another person
    bills: new Map(),
    payments: new Map(),
    attachments: [],
    calls: [],
    nextId: 1000,
  };
  const accounts = [
    { Id: "1", Name: "Travel", FullyQualifiedName: "Travel", AccountType: "Expense", AccountSubType: "Travel" },
    { Id: "2", Name: "Meals", FullyQualifiedName: "Travel:Meals", AccountType: "Expense", AccountSubType: "TravelMeals" },
    { Id: "3", Name: "Advertising & Marketing", FullyQualifiedName: "Advertising & Marketing", AccountType: "Expense", AccountSubType: "AdvertisingPromotional" },
    { Id: "4", Name: "Office Supplies", FullyQualifiedName: "Office Supplies", AccountType: "Expense", AccountSubType: "SuppliesMaterials" },
    { Id: "9", Name: "Operating Checking", FullyQualifiedName: "Operating Checking", AccountType: "Bank" },
    { Id: "10", Name: "Sales", FullyQualifiedName: "Sales", AccountType: "Income" },
  ];
  const json = (status, body) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
  const fault = (code, message, status = 400) => json(status, { Fault: { Error: [{ code, Message: message, Detail: message }], type: "ValidationFault" } });

  qb.fetch = async (url, init = {}) => {
    const u = new URL(url);
    const method = init.method ?? "GET";
    qb.calls.push(`${method} ${u.pathname}${u.search}`);
    if (u.href.startsWith("https://oauth.platform.intuit.com/")) {
      const form = new URLSearchParams(init.body);
      assert.match(init.headers.Authorization, /^Basic /);
      if (form.get("grant_type") === "authorization_code") {
        if (form.get("code") !== "good-code") return json(400, { error: "invalid_grant" });
        return json(200, { access_token: qb.accessToken, refresh_token: "refresh-1", expires_in: 3600, x_refresh_token_expires_in: 8640000 });
      }
      qb.refreshCount += 1;
      qb.accessToken = `access-${qb.refreshCount + 1}`;
      return json(200, { access_token: qb.accessToken, refresh_token: `refresh-${qb.refreshCount + 1}`, expires_in: 3600 });
    }
    if (u.href.startsWith("https://developer.api.intuit.com/")) return json(200, {});
    assert.equal(u.origin, "https://sandbox-quickbooks.api.intuit.com");
    if (qb.expireNextCall || init.headers.Authorization !== `Bearer ${qb.accessToken}`) {
      qb.expireNextCall = false;
      return json(401, { fault: "AuthenticationFailed" });
    }
    const rest = u.pathname.replace("/v3/company/4620816365/", "");
    const body = init.body && !String(init.headers["Content-Type"]).startsWith("multipart") ? JSON.parse(init.body) : null;

    if (rest === "companyinfo/4620816365") return json(200, { CompanyInfo: { CompanyName: "Tropical Distillery" } });
    if (rest === "query") {
      const q = u.searchParams.get("query");
      if (/from Account/.test(q)) return json(200, { QueryResponse: { Account: accounts } });
      if (/from Vendor/.test(q)) return json(200, { QueryResponse: { Vendor: qb.vendors } });
      const doc = /DocNumber = '([^']+)'/.exec(q)?.[1];
      if (doc) return json(200, { QueryResponse: { Bill: [...qb.bills.values()].filter((b) => b.DocNumber === doc) } });
    }
    if (rest === "vendor" && method === "POST") {
      if (qb.vendors.some((v) => v.DisplayName === body.DisplayName)) return fault("6240", "Duplicate Name Exists Error");
      const vendor = { Id: String(qb.nextId++), ...body, Active: true };
      qb.vendors.push(vendor);
      return json(200, { Vendor: vendor });
    }
    if (rest === "bill" && method === "POST" && !u.searchParams.has("operation")) {
      const bill = { Id: String(qb.nextId++), SyncToken: "0", ...body, LinkedTxn: [] };
      qb.bills.set(bill.Id, bill);
      return json(200, { Bill: bill });
    }
    if (rest === "billpayment" && method === "POST" && !u.searchParams.has("operation")) {
      const payment = { Id: String(qb.nextId++), SyncToken: "0", ...body };
      qb.payments.set(payment.Id, payment);
      const billId = body.Line[0].LinkedTxn[0].TxnId;
      qb.bills.get(billId).LinkedTxn.push({ TxnId: payment.Id, TxnType: "BillPaymentCheck" });
      return json(200, { BillPayment: payment });
    }
    const one = /^(bill|billpayment)\/(\d+)$/.exec(rest);
    if (one && method === "GET") {
      const map = one[1] === "bill" ? qb.bills : qb.payments;
      const record = map.get(one[2]);
      if (!record) return fault("610", "Object Not Found");
      return json(200, { [one[1] === "bill" ? "Bill" : "BillPayment"]: record });
    }
    if ((rest === "bill" || rest === "billpayment") && u.searchParams.get("operation") === "delete") {
      if (rest === "bill") {
        const bill = qb.bills.get(body.Id);
        if (bill.LinkedTxn.length) return fault("6000", "This bill has a payment");
        qb.bills.delete(body.Id);
      } else {
        const payment = qb.payments.get(body.Id);
        qb.payments.delete(body.Id);
        const bill = qb.bills.get(payment.Line[0].LinkedTxn[0].TxnId);
        if (bill) bill.LinkedTxn = bill.LinkedTxn.filter((t) => t.TxnId !== body.Id);
      }
      return json(200, { [rest === "bill" ? "Bill" : "BillPayment"]: { Id: body.Id, status: "Deleted" } });
    }
    if (rest === "upload") {
      const raw = Buffer.from(init.body);
      const meta = JSON.parse(/name="file_metadata_0"[\s\S]*?\r\n\r\n(\{.*\})\r\n/.exec(raw.toString("latin1"))[1]);
      qb.attachments.push({ billId: meta.AttachableRef[0].EntityRef.value, fileName: meta.FileName, hasBytes: raw.includes(JPEG) });
      return json(200, { AttachableResponse: [{ Attachable: { Id: String(qb.nextId++) } }] });
    }
    return fault("404", `fake QuickBooks doesn't know ${method} ${rest}`, 404);
  };
  return qb;
}

