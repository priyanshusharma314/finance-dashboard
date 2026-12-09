// Net worth from what the dashboard already has: bank balances, cash in hand, investments (funds and
// stocks), EPF, PPF and the other assets you entered, less what's owed on credit cards and loans.
// Shared by the dashboard (src/main.js) and the daily snapshot (api/daily-digest.js), so it must not
// import anything server-only.
export function netWorthOf(summary, investmentsPaise = null) {
  const accounts = (summary.accounts ?? []).filter((a) => !a.card);
  const banks = accounts.filter((a) => a.bank !== 'Cash');
  const sum = (list, pick) => list.reduce((total, item) => total + (pick(item) ?? 0), 0);
  const assets = {
    bank: sum(banks, (a) => a.balancePaise),
    // Cash counts only while you keep a balance for it (lib/wealth.js setCash).
    cash: sum(accounts.filter((a) => a.bank === 'Cash'), (a) => a.balancePaise),
    investments: investmentsPaise ?? 0,
    epf: summary.epf?.totalPaise ?? 0,
    ppf: summary.ppf ? summary.ppf.balancePaise : 0,
    other: sum(summary.otherAssets ?? [], (a) => a.valuePaise)
  };
  const owed = {
    cards: sum(summary.cards ?? [], (c) => c.owedPaise),
    loans: sum(summary.loans ?? [], (l) => l.outstandingPaise)
  };
  const assetsPaise = Object.values(assets).reduce((a, b) => a + b, 0);
  const owedPaise = Object.values(owed).reduce((a, b) => a + b, 0);
  return {
    totalPaise: assetsPaise - owedPaise,
    assetsPaise,
    owedPaise,
    assets,
    owed,
    // What isn't counted because Kosh doesn't know it yet.
    missing: [
      ...banks.filter((a) => a.balancePaise === null).map((a) => `${a.bank}${a.accountHint ? ` ••${a.accountHint}` : ''}`),
      ...(investmentsPaise === null ? ['investments'] : []),
      ...(summary.cards ?? []).filter((c) => c.owedPaise === null).map((c) => c.issuer)
    ]
  };
}
