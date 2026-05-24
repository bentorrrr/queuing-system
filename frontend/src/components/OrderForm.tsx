import { useState, type FormEvent } from 'react';
import { useNavigate } from 'react-router-dom';
import PageHeader from './ui/PageHeader';
import AlertBanner from './ui/AlertBanner';

interface FormFields {
  customerEmail: string;
  productId: string;
  quantity: string;
  price: string;
}

function Field({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div>
      <label className="block text-xs font-mono uppercase tracking-widest text-ink-dim mb-2">
        {label}
      </label>
      {children}
    </div>
  );
}

const inputClass =
  'w-full bg-canvas border border-border rounded px-3 py-2.5 text-sm font-mono text-ink ' +
  'placeholder:text-ink-muted focus:outline-none focus:border-accent focus:ring-1 focus:ring-accent/40 ' +
  'transition-colors';

export default function OrderForm() {
  const navigate = useNavigate();
  const [fields, setFields] = useState<FormFields>({
    customerEmail: '',
    productId: '',
    quantity: '1',
    price: '',
  });
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  function handleChange(e: React.ChangeEvent<HTMLInputElement>) {
    setFields((prev) => ({ ...prev, [e.target.name]: e.target.value }));
  }

  async function handleSubmit(e: FormEvent) {
    e.preventDefault();
    setSubmitting(true);
    setError(null);

    const quantity = Number(fields.quantity);
    const price = Number(fields.price);
    const totalAmount = quantity * price;

    try {
      const res = await fetch('/orders', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          customerEmail: fields.customerEmail,
          items: [{ productId: fields.productId, quantity, price }],
          totalAmount,
        }),
      });

      if (!res.ok) {
        const body = (await res.json()) as { message?: string; error?: string };
        throw new Error(body.message ?? body.error ?? `HTTP ${res.status}`);
      }

      const order = (await res.json()) as { id: string };
      navigate(`/orders/${order.id}`);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to place order');
    } finally {
      setSubmitting(false);
    }
  }

  const qty = Number(fields.quantity);
  const prc = Number(fields.price);
  const total = qty > 0 && prc > 0 ? qty * prc : null;

  return (
    <div className="max-w-md mx-auto mt-14">
      <PageHeader eyebrow="POST /orders" title="New Order" />

      <div className="bg-surface border border-border rounded-lg p-6">
        <form onSubmit={handleSubmit} className="space-y-5">
          <Field label="Customer Email">
            <input
              type="email"
              name="customerEmail"
              value={fields.customerEmail}
              onChange={handleChange}
              required
              className={inputClass}
              placeholder="you@example.com"
            />
          </Field>

          <Field label="Product ID">
            <input
              type="text"
              name="productId"
              value={fields.productId}
              onChange={handleChange}
              required
              className={inputClass}
              placeholder="prod-abc-123"
            />
          </Field>

          <div className="flex gap-4">
            <div className="flex-1">
              <Field label="Quantity">
                <input
                  type="number"
                  name="quantity"
                  value={fields.quantity}
                  onChange={handleChange}
                  min="1"
                  required
                  className={inputClass}
                />
              </Field>
            </div>
            <div className="flex-1">
              <Field label="Unit Price (£)">
                <input
                  type="number"
                  name="price"
                  value={fields.price}
                  onChange={handleChange}
                  min="0.01"
                  step="0.01"
                  required
                  className={inputClass}
                  placeholder="9.99"
                />
              </Field>
            </div>
          </div>

          {/* Total preview */}
          <div className="border border-border rounded px-4 py-3 flex items-center justify-between bg-canvas">
            <span className="text-xs font-mono uppercase tracking-widest text-ink-dim">Total</span>
            <span className="text-lg font-bold font-mono text-accent">
              {total !== null ? `£${total.toFixed(2)}` : '—'}
            </span>
          </div>

          {error && <AlertBanner variant="danger">{error}</AlertBanner>}

          <button
            type="submit"
            disabled={submitting}
            className="w-full bg-accent hover:bg-orange-400 disabled:bg-accent/30 disabled:cursor-not-allowed text-canvas font-bold py-3 rounded transition-colors text-sm tracking-wide"
          >
            {submitting ? 'Submitting…' : 'Place Order →'}
          </button>
        </form>
      </div>
    </div>
  );
}
