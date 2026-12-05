import React, { useState } from 'react';
import { BrowserRouter, Routes, Route, Navigate, useNavigate, useParams, useSearchParams, Outlet } from 'react-router-dom';
import { EventCategory } from './types';
import { AuthProvider } from './contexts/AuthContext';
import { BookingProvider, useBooking } from './contexts/BookingContext';
import { ToastProvider } from './contexts/ToastContext';
import { LocaleProvider } from './contexts/LocaleContext';
import { Navbar } from './components/Navbar';
import { Footer } from './components/Footer';
import { RoleRoute } from './components/RoleRoute';
import { TermsAcceptanceModal } from './components/TermsAcceptanceModal';

// Components & Shared Tools
import { EventCard } from './components/EventCard';
import { EmptyState } from './components/EmptyState';
import { ErrorBoundary } from './components/ErrorBoundary';
import { ChunkErrorBoundary } from './components/ChunkErrorBoundary';

// QRScanner is only needed on the /scan routes, and PWAInstallPrompt only on
// the client after boot — both pull heavy deps (jsqr, motion/react) that would
// otherwise sit in the entry chunk and delay first paint for every visitor.

// Public / Customer Pages (lazy-loaded for code splitting)
const Home = lazyWithRetry(() => import('./pages/Home').then(m => ({ default: m.Home })));
const SearchPage = lazyWithRetry(() => import('./pages/SearchPage').then(m => ({ default: m.SearchPage })));
const EventDetail = lazyWithRetry(() => import('./pages/EventDetail').then(m => ({ default: m.EventDetail })));
const CheckoutWizard = lazyWithRetry(() => import('./pages/CheckoutWizard').then(m => ({ default: m.CheckoutWizard })));
const ConfirmationPage = lazyWithRetry(() => import('./pages/ConfirmationPage').then(m => ({ default: m.ConfirmationPage })));
const MyTicketsPage = lazyWithRetry(() => import('./pages/MyTicketsPage').then(m => ({ default: m.MyTicketsPage })));
const AuthPage = lazyWithRetry(() => import('./pages/AuthPage').then(m => ({ default: m.AuthPage })));
const ProfilePage = lazyWithRetry(() => import('./pages/ProfilePage').then(m => ({ default: m.ProfilePage })));
const DigitalPassPage = lazyWithRetry(() => import('./pages/DigitalPassPage').then(m => ({ default: m.DigitalPassPage })));
const TicketPassPage = lazyWithRetry(() => import('./pages/TicketPassPage').then(m => ({ default: m.TicketPassPage })));
const CityPage = lazyWithRetry(() => import('./pages/CityPage').then(m => ({ default: m.CityPage })));
const BlogPage = lazyWithRetry(() => import('./pages/BlogPage').then(m => ({ default: m.BlogPage })));
const BlogPostPage = lazyWithRetry(() => import('./pages/BlogPostPage').then(m => ({ default: m.BlogPostPage })));
const TermsPage = lazyWithRetry(() => import('./pages/TermsPage').then(m => ({ default: m.TermsPage })));
const PaymentCallbackPage = lazyWithRetry(() => import('./pages/PaymentCallbackPage').then(m => ({ default: m.PaymentCallbackPage })));
const NotFoundPage = lazyWithRetry(() => import('./pages/NotFoundPage').then(m => ({ default: m.NotFoundPage })));
const QRScanner = lazyWithRetry(() => import('./components/QRScanner').then(m => ({ default: m.QRScanner })));
const PWAInstallPrompt = lazyWithRetry(() =>
  import('./components/PWAInstallPrompt').then(m => ({ default: m.PWAInstallPrompt }))
);

function HashPassRedirectHandler() {
  const navigate = useNavigate();
  React.useEffect(() => {
    const hash = window.location.hash;
    if (hash && hash.startsWith('#pass-')) {
      const ticketNumber = hash.replace('#pass-', '');
      if (ticketNumber) {
        fetch(`/api/passes/lookup?ticketNumber=${encodeURIComponent(ticketNumber)}`)
          .then(res => res.json())
          .then(data => {
            if (data.success && data.passSlug) {
              navigate(`/pass/${data.passSlug.id}?sig=${data.passSlug.sig}`, { replace: true });
            }
          })
          .catch(() => {});
      }
    }
  }, [navigate]);
  return null;
}

// Admin Dashboard Shell & Pages (lazy-loaded for code splitting)
const AdminLayoutPage = lazyWithRetry(() => import('./components/AdminLayoutPage').then(m => ({ default: m.AdminLayoutPage })));
const AdminDashboard = lazyWithRetry(() => import('./pages/admin/AdminDashboard').then(m => ({ default: m.AdminDashboard })));
const AdminEvents = lazyWithRetry(() => import('./pages/admin/AdminEvents').then(m => ({ default: m.AdminEvents })));
const AdminBookings = lazyWithRetry(() => import('./pages/admin/AdminBookings').then(m => ({ default: m.AdminBookings })));
const AdminBatchTickets = lazyWithRetry(() => import('./pages/admin/AdminBatchTickets').then(m => ({ default: m.AdminBatchTickets })));
const AdminSettings = lazyWithRetry(() => import('./pages/admin/AdminSettings').then(m => ({ default: m.AdminSettings })));
const AdminSeatMapBuilder = lazyWithRetry(() => import('./pages/admin/AdminSeatMapBuilder').then(m => ({ default: m.AdminSeatMapBuilder })));
const AdminCoupons = lazyWithRetry(() => import('./pages/admin/AdminCoupons').then(m => ({ default: m.AdminCoupons })));
const AdminReports = lazyWithRetry(() => import('./pages/admin/AdminReports').then(m => ({ default: m.AdminReports })));
const AdminReviews = lazyWithRetry(() => import('./pages/admin/AdminReviews').then(m => ({ default: m.AdminReviews })));
const AdminOrganizers = lazyWithRetry(() => import('./pages/admin/AdminOrganizers').then(m => ({ default: m.AdminOrganizers })));
const AdminPartners = lazyWithRetry(() => import('./pages/admin/AdminPartners').then(m => ({ default: m.AdminPartners })));

// Event Partner console (lazy-loaded)
const PartnerLayout = lazyWithRetry(() => import('./components/PartnerLayout').then(m => ({ default: m.PartnerLayout })));
const PartnerOverview = lazyWithRetry(() => import('./pages/partner/PartnerOverview').then(m => ({ default: m.PartnerOverview })));
const PartnerEvents = lazyWithRetry(() => import('./pages/partner/PartnerEvents').then(m => ({ default: m.PartnerEvents })));
const PartnerCounters = lazyWithRetry(() => import('./pages/partner/PartnerCounters').then(m => ({ default: m.PartnerCounters })));
const PartnerTeam = lazyWithRetry(() => import('./pages/partner/PartnerTeam').then(m => ({ default: m.PartnerTeam })));
const PartnerBookings = lazyWithRetry(() => import('./pages/partner/PartnerBookings').then(m => ({ default: m.PartnerBookings })));
const PartnerPayments = lazyWithRetry(() => import('./pages/partner/PartnerPayments').then(m => ({ default: m.PartnerPayments })));
const PartnerReports = lazyWithRetry(() => import('./pages/partner/PartnerReports').then(m => ({ default: m.PartnerReports })));
const PartnerActivity = lazyWithRetry(() => import('./pages/partner/PartnerActivity').then(m => ({ default: m.PartnerActivity })));
const PartnerProfile = lazyWithRetry(() => import('./pages/partner/PartnerProfile').then(m => ({ default: m.PartnerProfile })));
const AdminCounters = lazyWithRetry(() => import('./pages/admin/AdminCounters').then(m => ({ default: m.AdminCounters })));
const AdminShiftPage = lazyWithRetry(() => import('./pages/admin/AdminShiftPage').then(m => ({ default: m.AdminShiftPage })));
const OrganizerDashboard = lazyWithRetry(() => import('./pages/OrganizerDashboard').then(m => ({ default: m.OrganizerDashboard })));
const AdminUsers = lazyWithRetry(() => import('./pages/admin/AdminUsers').then(m => ({ default: m.AdminUsers })));

// Ticket Counter Dashboard Shell & Pages (lazy-loaded for code splitting)
const CounterLayout = lazyWithRetry(() => import('./components/CounterLayout').then(m => ({ default: m.CounterLayout })));
const CounterOverview = lazyWithRetry(() => import('./pages/counter/CounterOverview').then(m => ({ default: m.CounterOverview })));
const WalkInPage = lazyWithRetry(() => import('./pages/counter/WalkInPage').then(m => ({ default: m.WalkInPage })));
const ShiftPage = lazyWithRetry(() => import('./pages/counter/ShiftPage').then(m => ({ default: m.ShiftPage })));
const CounterOrders = lazyWithRetry(() => import('./pages/counter/CounterOrders').then(m => ({ default: m.CounterOrders })));
const MySalesPage = lazyWithRetry(() => import('./pages/counter/MySalesPage').then(m => ({ default: m.MySalesPage })));
const RemoteScannerPage = lazyWithRetry(() => import('./pages/counter/RemoteScannerPage').then(m => ({ default: m.RemoteScannerPage })));

// New Feature Pages (lazy-loaded)
const VerifyTicketPage = lazyWithRetry(() => import('./pages/VerifyTicketPage').then(m => ({ default: m.VerifyTicketPage })));
const CategoryLandingPage = lazyWithRetry(() => import('./pages/CategoryLandingPage').then(m => ({ default: m.CategoryLandingPage })));
const FestivalHubPage = lazyWithRetry(() => import('./pages/FestivalHubPage').then(m => ({ default: m.FestivalHubPage })));
const AdminCheckinDashboard = lazyWithRetry(() => import('./pages/admin/AdminCheckinDashboard').then(m => ({ default: m.AdminCheckinDashboard })));
import { readPreferredStoredActiveShift } from './lib/counterSession';

// Recovery wrapper for lazy imports.
//
// A chunk hash goes stale after every deploy: the old file no longer exists and
// the SPA fallback answers the .js request with index.html (HTTP 200), so the
// import fails with "Failed to fetch dynamically imported module". The sequence
// below is: back off and re-import once (deploy window), then reload a freshly
// fetched document (new hashed chunk names), then give up and let the error
// boundary handle it — all throttled so a genuinely missing chunk cannot loop.
function lazyWithRetry<T extends React.ComponentType<any>>(
  importFn: () => Promise<{ default: T }>
): React.LazyExoticComponent<T> {
  const KEY = 'av_chunk_retry_at';

  // Re-read the document into the HTTP cache before reloading. After a deploy
  // the cached index.html can still point at chunk hashes that no longer exist,
  // so a plain reload would just fail the exact same way a second time.
  const refreshDocument = async () => {
    try {
      await fetch('/', { cache: 'reload' });
    } catch {
      /* offline — the reload below uses whatever HTML is still available */
    }
  };

  return React.lazy(() =>
    importFn().catch(async (err) => {
      console.warn('[ChunkRetry] Chunk load failed, recovering...', err);

      // 1. Short backoff, then re-import: covers a chunk that is unavailable
      //    only for the few seconds of an in-progress deploy.
      await new Promise((resolve) => setTimeout(resolve, 1200));
      try {
        return await importFn();
      } catch (retryErr) {
        console.warn('[ChunkRetry] Re-import failed, reloading...', retryErr);
      }

      // 2. One cache-busted reload per 15s window — enough to pick up a
      //    finished deploy, while the throttle prevents a reload loop.
      const now = Date.now();
      const last = Number(sessionStorage.getItem(KEY) || 0);
      if (now - last > 15_000) {
        sessionStorage.setItem(KEY, String(now));
        await refreshDocument();
        window.location.reload();
        // Pending forever while the document reloads.
        return new Promise<{ default: T }>(() => {});
      }

      // 3. Reload budget exhausted — surface the original failure.
      throw err;
    })
  );
}

function CounterEntryPage() {
  const [hasActiveShift] = React.useState(() => readPreferredStoredActiveShift()?.status === 'open');

  return hasActiveShift ? <CounterOverview /> : <Navigate to="shift" replace />;
}

// Main Public Customer Shell Layout
function MainLayout() {
  const navigate = useNavigate();

  return (
    <div className="min-h-screen bg-[#090909] text-gray-100 font-sans flex flex-col justify-between selection:bg-[#D4AF37] selection:text-black">
      <a
        href="#main-content"
        className="sr-only focus:not-sr-only focus:fixed focus:top-4 focus:left-4 focus:z-[100] focus:px-4 focus:py-2 focus:rounded-lg focus:bg-[#D4AF37] focus:text-black focus:font-bold focus:shadow-lg"
      >
        Skip to main content
      </a>
      <Navbar onOpenSearch={() => navigate('/events')} />
      {/* The navbar is a fixed solid bar (h-14 sm:h-16); reserve exactly its
          height so no page content ever renders underneath it. */}
      <main id="main-content" className="flex-1 pt-14 sm:pt-16">
        <Outlet />
      </main>
      <Footer setActiveTab={(path) => navigate(path === 'home' ? '/' : `/${path}`)} />
    </div>
  );
}

// Route wrappers mapping context logic to react-router-dom
function HomeRoute() {
  const navigate = useNavigate();
  const { selectTicketsForCheckout } = useBooking();

  return (
    <Home
      onSelectEvent={(evt) => navigate(`/events/${evt.id}`)}
      onBookNow={(evt) => {
        navigate(`/events/${evt.id}`);
      }}
      onNavigateToSearch={(category?: EventCategory | 'all') =>
        navigate(
          category && category !== 'all'
            ? `/events?category=${encodeURIComponent(category)}`
            : '/events'
        )
      }
    />
  );
}

function EventDetailRoute() {
  const { eventId } = useParams<{ eventId: string }>();
  const navigate = useNavigate();
  const { getEventById, selectTicketsForCheckout } = useBooking();

  const event = getEventById(eventId || '');

  // Hide completed, cancelled, and draft events from public view
  if (!event || event.status === 'completed' || event.status === 'cancelled' || event.status === 'draft') {
    return (
      <div className="pt-28 pb-20 text-center">
        <EmptyState
          title="Event Not Found"
          description="The event you are looking for may have concluded or been updated."
          actionLabel="Explore All Events"
          onAction={() => navigate('/')}
        />
      </div>
    );
  }

  return (
    <EventDetail
      event={event}
      onBack={() => navigate('/')}
      onProceedToCheckout={(evt, tier, quantity, selectedSeats, items) => {
        selectTicketsForCheckout(evt, tier, quantity, selectedSeats, items);
        navigate('/checkout');
      }}
      onSelectEvent={(evt) => navigate(`/events/${evt.id}`)}
    />
  );
}

function SearchRoute() {
  const navigate = useNavigate();
  const [searchParams] = useSearchParams();
  const { selectTicketsForCheckout } = useBooking();

  // Honour the category the Home page (or any other link) passed in the URL so
  // the search results open with that filter actually applied.
  const categoryParam = searchParams.get('category') || 'all';
  const validCategories: (EventCategory | 'all')[] = [
    'all', 'concert', 'comedy', 'sports', 'theatre', 'festival',
  ];
  const initialCategory = validCategories.includes(categoryParam as EventCategory | 'all')
    ? (categoryParam as EventCategory | 'all')
    : 'all';

  return (
    <SearchPage
      initialCategory={initialCategory}
      onSelectEvent={(evt) => navigate(`/events/${evt.id}`)}
      onBookNow={(evt) => {
        navigate(`/events/${evt.id}`);
      }}
    />
  );
}

function CheckoutRoute() {
  const navigate = useNavigate();

  return (
    <CheckoutWizard
      onBack={() => navigate(-1)}
      onSuccess={() => navigate('/confirmation')}
    />
  );
}

function ConfirmationRoute() {
  const navigate = useNavigate();

  return (
    <ConfirmationPage
      onGoToMyTickets={() => navigate('/account/tickets')}
      onExploreMore={() => navigate('/')}
    />
  );
}

function FavoritesRoute() {
  const navigate = useNavigate();
  const { events, favorites, selectTicketsForCheckout } = useBooking();
  const favoriteEvents = events.filter((e) => favorites.includes(e.id));

  return (
    <div className="pb-24 pt-20 max-w-7xl mx-auto px-4 sm:px-6 lg:px-8 space-y-8 animate-in fade-in">
      <div className="border-b border-white/10 pb-6">
        <h1 className="font-heading font-extrabold text-3xl text-white">
          Saved Favorite Shows ({favoriteEvents.length})
        </h1>
        <p className="text-xs text-gray-400 mt-1">Your bookmarked concerts, comedy nights, and festivals.</p>
      </div>

      {favoriteEvents.length > 0 ? (
        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-6">
          {favoriteEvents.map((evt) => (
            <EventCard
              key={evt.id}
              event={evt}
              onSelectEvent={(e) => navigate(`/events/${e.id}`)}
              onBookNow={(e) => {
                navigate(`/events/${e.id}`);
              }}
            />
          ))}
        </div>
      ) : (
        <EmptyState
          title="No Saved Shows Yet"
          description="Click the heart icon on any event card to save it to your wishlist."
          actionLabel="Explore Events"
          onAction={() => navigate('/')}
        />
      )}
    </div>
  );
}

function SuspenseWrapper({ children }: { children: React.ReactNode }) {
  return (
    <ChunkErrorBoundary>
      <React.Suspense fallback={
        <div className="min-h-screen bg-[#070707] flex items-center justify-center">
          <div className="w-8 h-8 border-2 border-[#D4AF37]/30 border-t-[#D4AF37] rounded-full animate-spin" />
        </div>
      }>
        {children}
      </React.Suspense>
    </ChunkErrorBoundary>
  );
}

export default function App() {
  // Register service worker on mount (kept out of the entry chunk — the
  // prompt module also carries motion/react, which nothing needs at boot).
  React.useEffect(() => {
    import('./components/PWAInstallPrompt')
      .then((m) => m.registerServiceWorker())
      .catch(() => {});
  }, []);

  return (
    <ErrorBoundary>
    <ToastProvider>
    <AuthProvider>
      <BookingProvider>
        <LocaleProvider>
        <BrowserRouter>
          <HashPassRedirectHandler />
          <SuspenseWrapper>
          <Routes>
            {/* Secure Fullscreen Digital Pass Routes */}
            <Route path="/pass/:slug/:signature" element={<TicketPassPage />} />
            <Route path="/pass/:passId" element={<TicketPassPage />} />

            {/* Main Website Customer Routes */}
            <Route path="/" element={<MainLayout />}>
              <Route index element={<HomeRoute />} />
              <Route path="events" element={<SearchRoute />} />
              <Route path="events/:eventId" element={<EventDetailRoute />} />
              <Route path="checkout" element={<CheckoutRoute />} />
              <Route path="confirmation" element={<ConfirmationRoute />} />
              <Route path="organizer" element={<OrganizerDashboard />} />
              <Route path="login" element={<AuthPage />} />
              <Route path="kolhapur" element={<CityPage city="kolhapur" />} />
              <Route path="maharashtra" element={<CityPage city="maharashtra" />} />
              <Route path="india" element={<CityPage city="india" />} />
              <Route path="pune" element={<CityPage city="pune" />} />
              <Route path="mumbai" element={<CityPage city="mumbai" />} />
              <Route path="blog" element={<BlogPage />} />
              <Route path="blog/:slug" element={<BlogPostPage />} />
              <Route path="terms" element={<TermsPage />} />
              <Route path="payment/phonepe/return" element={<PaymentCallbackPage />} />
              <Route path="payment-callback" element={<PaymentCallbackPage />} />
              <Route path="verify" element={<VerifyTicketPage />} />
              <Route path="verify/:ticketNumber" element={<VerifyTicketPage />} />

              {/* Category Landing Pages for SEO */}
              <Route path="concerts-in-kolhapur" element={<CategoryLandingPage />} />
              <Route path="comedy-shows-kolhapur" element={<CategoryLandingPage />} />
              <Route path="ganeshotsav-events" element={<CategoryLandingPage />} />
              <Route path="sports-events-kolhapur" element={<CategoryLandingPage />} />
              <Route path="theatre-plays-kolhapur" element={<CategoryLandingPage />} />
              <Route path="navratri-events-kolhapur" element={<CategoryLandingPage />} />

              {/* Festival Season Hubs */}
              <Route path="festival/:festivalId" element={<FestivalHubPage />} />

              {/* Guarded Account Routes */}
              <Route
                path="account/*"
                element={
                  <RoleRoute allow={['customer', 'admin', 'ticket_counter']}>
                    <Routes>
                      <Route path="tickets" element={<MyTicketsPage onExploreEvents={() => {}} />} />
                      <Route path="favorites" element={<FavoritesRoute />} />
                      <Route path="profile" element={<ProfilePage />} />
                      <Route path="*" element={<Navigate to="/account/profile" replace />} />
                    </Routes>
                  </RoleRoute>
                }
              />
            </Route>

            {/* Admin Dashboard Routes (Role: admin only) */}
            <Route
              path="/admin"
              element={
                <RoleRoute allow={['admin']}>
                  <AdminLayoutPage />
                </RoleRoute>
              }
            >
              <Route index element={<AdminDashboard />} />
              <Route path="users" element={<AdminUsers />} />
              <Route path="events" element={<AdminEvents />} />
              <Route path="organizers" element={<AdminOrganizers />} />
              <Route path="partners" element={<AdminPartners />} />
              <Route path="seatmap" element={<AdminSeatMapBuilder />} />
              <Route path="bookings" element={<AdminBookings />} />
              <Route path="batch-tickets" element={<AdminBatchTickets />} />
              <Route path="coupons" element={<AdminCoupons />} />
              <Route path="reports" element={<AdminReports />} />
              <Route path="reviews" element={<AdminReviews />} />
              <Route path="counters" element={<AdminCounters />} />
              <Route path="shifts" element={<AdminShiftPage />} />
              <Route path="scan" element={<QRScanner />} />
              <Route path="checkin" element={<AdminCheckinDashboard />} />
              <Route path="settings" element={<AdminSettings />} />
              <Route path="*" element={<Navigate to="/admin" replace />} />
            </Route>

            {/* Event Partner Console (Role: event_partner / partner_staff).
                Hiding nav is not the security boundary: every /api/partner/*
                route re-derives the partner scope server-side. */}
            <Route
              path="/partner"
              element={
                <RoleRoute allow={['event_partner', 'partner_staff']}>
                  <PartnerLayout />
                </RoleRoute>
              }
            >
              <Route index element={<PartnerOverview />} />
              <Route path="events" element={<PartnerEvents />} />
              <Route path="counters" element={<PartnerCounters />} />
              <Route path="team" element={<PartnerTeam />} />
              <Route path="bookings" element={<PartnerBookings />} />
              <Route path="payments" element={<PartnerPayments />} />
              <Route path="reports" element={<PartnerReports />} />
              <Route path="activity" element={<PartnerActivity />} />
              <Route path="profile" element={<PartnerProfile />} />
              <Route path="*" element={<Navigate to="/partner" replace />} />
            </Route>

            {/* Ticket Counter Dashboard Routes (Role: admin or ticket_counter) */}
            <Route
              path="/counter"
              element={
                <RoleRoute allow={['admin', 'ticket_counter']}>
                  <CounterLayout />
                </RoleRoute>
              }
            >
              {/* New counter sessions must select an assigned user and verify a PIN first. */}
              <Route index element={<CounterEntryPage />} />
              <Route path="shift" element={<ShiftPage />} />
              <Route path="my-sales" element={<MySalesPage />} />
              <Route path="scan" element={<QRScanner />} />
              <Route path="remote-scan" element={<RemoteScannerPage />} />
              <Route path="walk-in" element={<WalkInPage />} />
              <Route path="orders" element={<CounterOrders />} />
              <Route path="*" element={<Navigate to="/counter" replace />} />
            </Route>

            {/* 404 - Not Found (inside MainLayout for consistent nav/footer) */}
            <Route path="*" element={<MainLayout />}>
              <Route path="*" element={<NotFoundPage />} />
            </Route>
          </Routes>
          </SuspenseWrapper>
        </BrowserRouter>
        <React.Suspense fallback={null}>
          <PWAInstallPrompt />
        </React.Suspense>
        </LocaleProvider>
      </BookingProvider>
    </AuthProvider>
    </ToastProvider>
    </ErrorBoundary>
  );
}
