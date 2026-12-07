// Net worth from what the dashboard already has: bank balances, investments (funds and stocks),
// EPF and PPF, less what's owed on credit cards and loans. Shared by the dashboard (src/main.js)
// and the daily snapshot (api/daily-digest.js), so it must not import anything server-only.
export function netWorthOf(summary, investmentsPaise = null) {
  const banks = (summary.accounts ?? []).filter((a) => !a.card);
  const sum = (list, pick) => list.reduce((total, item) => total + (pick(item) ?? 0), 0);
  const assets = {
    bank: sum(banks, (a) => a.balancePaise),
    investments: investmentsPaise ?? 0,
    epf: summary.epf?.totalPaise ?? 0,
    ppf: summary.ppf ? summary.ppf.balancePaise : 0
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
      ...banks.filter((a) => a.balancePaise === null).map((a) => `${a.bank} ••${a.accountHint}`),
      ...(investmentsPaise === null ? ['investments'] : []),
      ...(summary.cards ?? []).filter((c) => c.owedPaise === null).map((c) => c.issuer)
    ]
  };
}
