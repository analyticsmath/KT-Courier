import { customerRefundWalletDisplayState } from "@/lib/services/customer-wallet-presentation";
import { listCustomerRecentPayments } from "@/lib/services/customer-recent-payments.service";
import { EditorialTable, MetricTile, OperationalPanel, ProtectedState } from "@/components/protected-v2";
import { CustomerLoyaltyWalletPanel } from "@/components/customer/CustomerLoyaltyWalletPanel";
import { CustomerAction, CustomerPage } from "@/components/protected-v2/customer/CustomerPresentation";
import { formatCustomerDateTime, formatCustomerMoney } from "@/lib/customer-presentation/customer-order-presentation";
import { requireAuth } from "@/lib/auth/guards";
import { getCustomerWalletSummary, listCustomerWalletTransactions } from "@/lib/services/customer-wallet.service";

export default async function CustomerWalletPage() {
  const user = await requireAuth();
  const [wallet, transactions, recentPayments] = await Promise.all([
    getCustomerWalletSummary(user.id),
    listCustomerWalletTransactions(user.id, { page: 1, pageSize: 5 }),
    listCustomerRecentPayments(user.id),
  ]);

  const walletState = customerRefundWalletDisplayState(wallet);
  return (
    <CustomerPage eyebrow="Customer funds" title="Wallet" description="Your ZAR customer wallet, refunds and independently verified loyalty rewards.">
      {walletState !== "AVAILABLE" ? (
        <ProtectedState
          kind={walletState === "EMPTY" ? "empty" : "unavailable"}
          title={walletState === "EMPTY" ? "No wallet credits yet" : "Wallet records are unavailable"}
          description={walletState === "EMPTY"
            ? "Your wallet appears when a qualifying refund, referral reward or redeemed loyalty credit is recorded. Payments are listed separately."
            : "Your wallet records cannot be read right now. Please contact support."}
        />
      ) : <>
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
          <MetricTile label="Available balance" value={formatCustomerMoney(wallet.availableBalance, wallet.currency)} description="Spendable at parcel and marketplace checkout" />
          <MetricTile label="Reserved for checkout" value={formatCustomerMoney(wallet.reservedBalance ?? "0.00", wallet.currency)} description="Held for pending split-payment checkouts" />
          <MetricTile label="Refunds being held" value={formatCustomerMoney(wallet.refundHeldBalance, wallet.currency)} description="Reserved refunds are not spendable" />
        </div>
        <OperationalPanel title="Recent wallet activity" action={<CustomerAction href="/account/wallet/transactions">View all activity</CustomerAction>}>
          <EditorialTable
            caption="Recent wallet activity"
            mobileMode="stack"
            rows={transactions.data.map((transaction) => ({ ...transaction, id: transaction.journalReference }))}
            emptyState={<p className="eo-table-empty" role="status">No wallet transactions yet.</p>}
            columns={[
              { id: "date", header: "Posted", cell: (transaction) => formatCustomerDateTime(transaction.postedAt) ?? "—" },
              { id: "description", header: "Description", cell: (transaction) => transaction.description ?? transaction.type.replaceAll("_", " ") },
              { id: "amount", header: "Amount", align: "end", cell: (transaction) => `${transaction.direction === "CREDIT" ? "+" : "−"}${formatCustomerMoney(transaction.amount, transaction.currency)}` },
            ]}
          />
        </OperationalPanel>
      </>}
      <CustomerLoyaltyWalletPanel />
      <OperationalPanel title="Recent payments" description="Actual parcel and marketplace payment records, separate from your customer wallet. Test transactions are identified as sandbox payments.">
        <EditorialTable
          caption="Recent payments"
          mobileMode="stack"
          rows={recentPayments.map((payment) => ({ ...payment, id: payment.reference }))}
          emptyState={<p className="eo-table-empty" role="status">No payments recorded for this account yet.</p>}
          columns={[
            { id: "date", header: "Date", cell: (payment) => formatCustomerDateTime(payment.createdAt) ?? "—" },
            { id: "reference", header: "Payment", cell: (payment) => payment.reference },
            { id: "purpose", header: "For", cell: (payment) => payment.description },
            { id: "status", header: "Status", cell: (payment) => payment.status.replaceAll("_", " ") },
            { id: "mode", header: "Mode", cell: (payment) => payment.environment === "SANDBOX" ? "Test mode" : payment.environment === "PRODUCTION" ? "Live" : "Not started" },
            { id: "amount", header: "Amount", align: "end", cell: (payment) => formatCustomerMoney(payment.amount, payment.currency) },
          ]}
        />
      </OperationalPanel>
      <OperationalPanel title="Wallet boundary"><p className="text-sm leading-6 text-[var(--eo-text-secondary)]">Your wallet receives qualifying refunds, referral rewards, cashback and redeemed loyalty credits, and can be spent on parcel bookings and marketplace store orders. An authorized Super Admin can add eligible wallet credit. Customers cannot directly top up, transfer between accounts, or withdraw wallet funds as cash.</p></OperationalPanel>
    </CustomerPage>
  );
}
