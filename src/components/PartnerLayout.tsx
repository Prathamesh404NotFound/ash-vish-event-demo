import React, { useState } from 'react';
import { Link, NavLink, Outlet, useLocation, useNavigate } from 'react-router-dom';
import {
  Activity, ArrowLeft, BarChart3, CalendarDays, ChevronLeft, ChevronRight, CreditCard, LayoutDashboard,
  Menu, Store, Users, UserCircle, Wallet, X,
} from 'lucide-react';
import { useAuth } from '../contexts/AuthContext';
import { usePartnerApi, Badge } from './partner/PartnerUI';

const NAV = [
  { title: 'Overview', path: '/partner', icon: LayoutDashboard, end: true },
  { title: 'My Events', path: '/partner/events', icon: CalendarDays },
  { title: 'Ticket Counters', path: '/partner/counters', icon: Store },
  { title: 'My Team', path: '/partner/team', icon: Users },
  { title: 'Bookings & Sales', path: '/partner/bookings', icon: Wallet },
  { title: 'Payment Records', path: '/partner/payments', icon: CreditCard },
  { title: 'Reports', path: '/partner/reports', icon: BarChart3 },
  { title: 'Activity Logs', path: '/partner/activity', icon: Activity },
  { title: 'Profile & Settings', path: '/partner/profile', icon: UserCircle },
];

export const PartnerLayout: React.FC = () => {
  const { user } = useAuth();
  const location = useLocation();
  const navigate = useNavigate();
  const [collapsed, setCollapsed] = useState(false);
  const [mobileOpen, setMobileOpen] = useState(false);
  const { data } = usePartnerApi<{ partner: any; viewer: any }>('/api/partner/me');

  const partner = data?.partner;
  const viewer = data?.viewer;
  const isOwner = viewer?.kind === 'partner';
  const currentTitle =
    NAV.find((n) => (n.end ? location.pathname === n.path : location.pathname.startsWith(n.path)))?.title || 'Partner';

  const navItems = NAV.filter((item) => isOwner || item.path !== '/partner/team');

  return (
    <div className="min-h-screen bg-[#0A0A0A] text-white">
      {/* Mobile top bar */}
      <div className="lg:hidden fixed top-0 inset-x-0 z-50 bg-[#121212] border-b border-white/10 px-3 py-2.5 flex items-center justify-between">
        <div className="flex items-center gap-2.5">
          <button
            onClick={() => setMobileOpen((v) => !v)}
            className="p-2 rounded-lg bg-white/5 text-gray-400 hover:text-white"
            aria-label="Toggle navigation"
          >
            {mobileOpen ? <X className="w-4 h-4" /> : <Menu className="w-4 h-4" />}
          </button>
          <Link to="/partner" className="flex items-center gap-2">
            <img
              src="/ashvish-logo.png"
              alt="Ash-vish"
              onError={(e) => { if (e.currentTarget.src.includes('ashvish-logo.png')) e.currentTarget.src = '/favicon-192.png'; }}
              className="w-7 h-7 rounded-lg object-cover"
            />
            <span className="font-heading font-bold text-xs leading-none">
              Ash-vish <span className="text-[#D4AF37]">partner</span>
            </span>
          </Link>
        </div>
        <span className="text-[10px] font-bold text-[#D4AF37] uppercase tracking-wider">{currentTitle}</span>
      </div>

      {mobileOpen && (
        <div className="lg:hidden fixed inset-0 z-40 bg-black/60 backdrop-blur-sm" onClick={() => setMobileOpen(false)}>
          <div className="absolute top-12 inset-x-0 bg-[#121212] border-b border-white/10 max-h-[72vh] overflow-y-auto" onClick={(e) => e.stopPropagation()}>
            <div className="p-2 space-y-0.5">
              {navItems.map((item) => (
                <NavLink
                  key={item.path}
                  to={item.path}
                  end={item.end}
                  onClick={() => setMobileOpen(false)}
                  className={({ isActive }) =>
                    `flex items-center gap-3 px-3 py-2.5 rounded-xl text-xs font-semibold transition-colors ${
                      isActive ? 'bg-[#D4AF37] text-black' : 'text-gray-400 hover:text-white hover:bg-white/5'
                    }`
                  }
                >
                  <item.icon className="w-4 h-4" />
                  <span>{item.title}</span>
                </NavLink>
              ))}
            </div>
            <div className="p-2 border-t border-white/10">
              <button
                onClick={() => { setMobileOpen(false); navigate('/'); }}
                className="w-full flex items-center justify-center gap-2 py-2.5 rounded-xl bg-white/5 text-gray-400 text-xs font-semibold"
              >
                <ArrowLeft className="w-3.5 h-3.5" /> Back to Site
              </button>
            </div>
          </div>
        </div>
      )}

      <div className="hidden lg:flex min-h-screen">
        <aside className={`flex-shrink-0 bg-[#121212] border-r border-white/10 flex flex-col transition-all duration-300 ${collapsed ? 'w-16' : 'w-64'}`}>
          <div className={`p-3 border-b border-white/10 flex items-center ${collapsed ? 'justify-center' : 'justify-between'}`}>
            {collapsed ? (
              <button onClick={() => setCollapsed(false)} className="p-1.5 rounded-lg hover:bg-white/10 text-gray-500" title="Expand">
                <ChevronRight className="w-4 h-4" />
              </button>
            ) : (
              <>
                <Link to="/partner" className="flex items-center gap-2.5 min-w-0">
                  <img
                    src="/ashvish-logo.png"
                    alt="Ash-vish"
                    onError={(e) => { if (e.currentTarget.src.includes('ashvish-logo.png')) e.currentTarget.src = '/favicon-192.png'; }}
                    className="w-8 h-8 rounded-lg object-cover shrink-0"
                  />
                  <div className="min-w-0">
                    <span className="font-heading font-bold text-xs block leading-none truncate">
                      Ash-vish <span className="text-[#D4AF37]">partner</span>
                    </span>
                    <span className="text-[9px] uppercase tracking-widest text-gray-500">Console</span>
                  </div>
                </Link>
                <button onClick={() => setCollapsed(true)} className="p-1.5 rounded-lg hover:bg-white/10 text-gray-500" title="Collapse">
                  <ChevronLeft className="w-4 h-4" />
                </button>
              </>
            )}
          </div>

          {!collapsed && (
            <div className="p-3 border-b border-white/10">
              <div className="p-2.5 rounded-xl bg-[#1A1A1A] border border-white/5">
                <p className="text-[11px] font-bold text-white truncate">{partner?.organizationName || partner?.name || user?.name || 'Event Partner'}</p>
                <p className="text-[10px] text-gray-500 truncate">{viewer?.email || user?.email}</p>
                <div className="mt-1.5 flex items-center gap-1.5">
                  <Badge tone={isOwner ? 'gold' : 'gray'}>{isOwner ? 'Partner' : 'Sub-user'}</Badge>
                  {partner?.status === 'suspended' && <Badge tone="red">Suspended</Badge>}
                </div>
              </div>
            </div>
          )}

          <nav className="flex-1 overflow-y-auto p-2 space-y-0.5" aria-label="Partner sections">
            {navItems.map((item) => (
              <NavLink
                key={item.path}
                to={item.path}
                end={item.end}
                title={item.title}
                className={({ isActive }) =>
                  `flex items-center gap-2.5 rounded-xl text-xs font-semibold transition-colors ${
                    collapsed ? 'justify-center px-0 py-2.5' : 'px-3 py-2.5'
                  } ${isActive ? 'bg-[#D4AF37] text-black' : 'text-gray-400 hover:text-white hover:bg-[#1C1C1C]'}`
                }
              >
                <item.icon className="w-4 h-4 shrink-0" />
                {!collapsed && <span className="truncate">{item.title}</span>}
              </NavLink>
            ))}
          </nav>

          <div className="p-2 border-t border-white/10">
            <button
              onClick={() => navigate('/')}
              className={`w-full rounded-xl bg-[#1C1C1C] hover:bg-[#262626] text-gray-400 hover:text-white text-xs font-semibold transition-colors ${
                collapsed ? 'py-2.5' : 'flex items-center justify-center gap-2 py-2.5 px-3'
              }`}
              title="Return to Site"
            >
              <ArrowLeft className="w-3.5 h-3.5" />
              {!collapsed && <span>Back to Site</span>}
            </button>
          </div>
        </aside>

        <main className="flex-1 min-w-0 p-6 lg:p-8 overflow-y-auto">
          <Outlet />
        </main>
      </div>

      <main className="lg:hidden min-h-screen pt-12 pb-6 px-3 sm:px-4">
        <Outlet />
      </main>
    </div>
  );
};

export default PartnerLayout;
