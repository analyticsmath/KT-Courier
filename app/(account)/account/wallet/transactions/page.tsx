import { EditorialTable, OperationalPanel, ProtectedPagination } from "@/components/protected-v2";
import { CustomerAction, CustomerPage } from "@/components/protected-v2/customer/CustomerPresentation";
import { formatCustomerDateTime, formatCustomerMoney } from "@/lib/customer-presentation/customer-order-presentation";
import { requireAuth } from "@/lib/auth/guards";
import { listCustomerWalletTransactions } from "@/lib/services/customer-wallet.service";

const PAGE_SIZE = 20;

export default async function CustomerWalletTransactionsPage({ searchParams }: { searchParams: Promise<{ page?: string }> }) {
  const user = await requireAuth();
  const query = await searchParams;
  const pageValue = Number(query.page);
  const page = Number.isSafeInteger(pageValue) && pageValue > 0 ? pageValue : 1;
  const transactions = await listCustomerWalletTransactions(user.id, { page, pageSize: PAGE_SIZE });
  const rows = transactions.data.map((transaction) => ({ ...transaction, id: transaction.journalReference }));
  return (
    <CustomerPage eyebrow="Customer funds" title="Wallet activity" description="Wallet activity in ZAR. The running balance is calculated in statement order from your posted ledger entries." actions={<CustomerAction href="/account/wallet">Back to wallet</CustomerAction>}>
      <OperationalPanel title="Transactions">
        <EditorialTable
          caption="Wallet transactions"
          mobileMode="stack"
          rows={rows}
          emptyState={<p className="eo-table-empty" role="status">No wallet transactions yet.</p>}
          columns={[
            { id: "date", header: "Posted", cell: (transaction) => formatCustomerDateTime(transaction.postedAt) ?? "—" },
            { id: "reference", header: "Journal reference", cell: (transaction) => transaction.journalReference },
            { id: "description", header: "Description", cell: (transaction) => transaction.description ?? transaction.type.replaceAll("_", " ") },
            { id: "origin", header: "Origin", cell: (transaction) => transaction.actorType === "SYSTEM" ? "System" : "Authorized user operation" },
            { id: "direction", header: "Direction", cell: (transaction) => transaction.direction === "CREDIT" ? "Credit" : "Debit" },
            { id: "amount", header: "Amount", align: "end", cell: (transaction) => `${transaction.direction === "CREDIT" ? "+" : "−"}${formatCustomerMoney(transaction.amount, transaction.currency)}` },
            { id: "balance", header: "Balance after", align: "end", cell: (transaction) => formatCustomerMoney(transaction.statementBalanceAfter, transaction.currency) },
          ]}
        />
      </OperationalPanel>
      <ProtectedPagination currentPage={transactions.pagination.page} pageCount={transactions.pagination.totalPages} hrefForPage={(nextPage) => `/account/wallet/transactions?page=${nextPage}`} />
    </CustomerPage>
  );
}
