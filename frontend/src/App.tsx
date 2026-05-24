import { BrowserRouter, NavLink, Route, Routes } from 'react-router-dom';
import OrderForm from './components/OrderForm';
import OrderList from './components/OrderList';
import OrderTracker from './components/OrderTracker';
import EventTimeline from './components/EventTimeline';

function Nav() {
  const linkClass = ({ isActive }: { isActive: boolean }) =>
    `text-sm font-mono tracking-wide px-3 py-1.5 transition-colors rounded-sm ${
      isActive
        ? 'text-accent bg-accent/8 border border-accent/20'
        : 'text-ink-dim hover:text-ink hover:bg-raised border border-transparent'
    }`;

  return (
    <nav className="border-b border-border bg-surface sticky top-0 z-10">
      <div className="max-w-5xl mx-auto px-6 py-3 flex items-center gap-2">
        <div className="flex items-center gap-2 mr-6">
          <div className="w-2 h-2 rounded-full bg-accent" />
          <span className="font-sans font-bold text-ink tracking-tight text-base">OrderFlow</span>
        </div>
        <NavLink to="/" end className={linkClass}>new_order</NavLink>
        <NavLink to="/orders" className={linkClass}>orders</NavLink>
        <NavLink to="/timeline" className={linkClass}>event_log</NavLink>
      </div>
    </nav>
  );
}

export default function App() {
  return (
    <BrowserRouter>
      <div className="min-h-screen bg-canvas">
        <Nav />
        <main className="px-6 pb-20">
          <Routes>
            <Route path="/" element={<OrderForm />} />
            <Route path="/orders" element={<OrderList />} />
            <Route path="/orders/:id" element={<OrderTracker />} />
            <Route path="/timeline" element={<EventTimeline />} />
          </Routes>
        </main>
      </div>
    </BrowserRouter>
  );
}
