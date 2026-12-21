import { Prisma } from "@prisma/client";

/** Read the wallet statement from one account and one repeatable-read snapshot.
 * The running balance is in the displayed deterministic statement order; it is
 * not a mutable balance saved by a caller or a projection of legacy transactions.
 */
export async function readWalletStatementInTx(
  tx: Prisma.TransactionClient,
  account: { id: string; currentBalance: Prisma.Decimal } | null,
  input: Readonly<{ page: number; pageSize: number }>,
) {
  const pageSize = Number.isSafeInteger(input.pageSize) ? Math.max(1, Math.min(100, input.pageSize)) : 20;
  const requestedPage = Number.isSafeInteger(input.page) ? Math.max(1, input.page) : 1;
  const where = { accountId: account?.id ?? "" };
  const total = account ? await tx.ledgerEntry.count({ where }) : 0;
  const totalPages = Math.ceil(total / pageSize);
  const page = Math.min(requestedPage, totalPages || 1);
  const entries = account && total ? await tx.ledgerEntry.findMany({
    where,
    select: { id: true, direction: true, amount: true, createdAt: true, journal: { select: {
      reference: true, type: true, memo: true, postedAt: true, correlationId: true,
      sourceReference: true, createdByUserId: true, metadata: true,
    } } },
    orderBy: [{ createdAt: "desc" }, { id: "desc" }],
    skip: (page - 1) * pageSize,
    take: pageSize,
  }) : [];

  let running = new Prisma.Decimal(account?.currentBalance ?? 0);
  const first = entries[0];
  if (page > 1 && first) {
    // Undo entries that precede the first visible row in a newest-first
    // statement. A bounded page never assumes that its newest row is current.
    const newer = await tx.ledgerEntry.groupBy({
      by: ["direction"],
      where: { ...where, OR: [
        { createdAt: { gt: first.createdAt } },
        { createdAt: first.createdAt, id: { gt: first.id } },
      ] },
      _sum: { amount: true },
    });
    for (const row of newer) {
      const amount = row._sum.amount ?? new Prisma.Decimal(0);
      running = row.direction === "CREDIT" ? running.minus(amount) : running.plus(amount);
    }
  }
  const data = entries.map(entry => {
    const statementBalanceAfter = running.toFixed(2);
    running = entry.direction === "CREDIT" ? running.minus(entry.amount) : running.plus(entry.amount);
    return { ...entry, statementBalanceAfter };
  });
  return { data, pagination: { page, pageSize, total, totalPages } };
}
