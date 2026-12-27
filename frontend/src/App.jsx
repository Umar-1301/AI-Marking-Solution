import { useState, useCallback, useEffect, useRef } from 'react'
import { flushSync } from 'react-dom'
import { BrowserRouter, Routes, Route, Navigate, NavLink, useNavigate } from 'react-router-dom'
import { AuthProvider, useAuth } from './context/AuthContext'
import { useInactivityTimer } from './hooks/useInactivityTimer'
import useCompactView from './hooks/useCompactView'
import { mobileMenuLinks } from './utils/viewQueries'
import InactivityModal from './components/InactivityModal'
import Home from './pages/Home'
import Login from './pages/Login'
import Signup from './pages/Signup'
import CreateClass from './pages/CreateClass'
import StudentMarking from './pages/StudentMarking'
import SelectQuestion from './pages/SelectQuestion'
import StudentFeedback from './pages/StudentFeedback'
import ReviewClass from './pages/ReviewClass'
import ReviewEssay from './pages/ReviewEssay'
import PreviousSessions from './pages/PreviousSessions'
import './App.css'

function ProtectedRoute({ children }) {
    const { user } = useAuth()
    return user ? children : <Navigate to="/login" replace />
}

function PublicRoute({ children }) {
    const { user } = useAuth()
    return user ? <Navigate to="/" replace /> : children
}

function DesktopOnlyRoute({ children }) {
    const isCompact = useCompactView()
    return isCompact ? <Navigate to="/" replace /> : children
}

// True for a plain left-click with no modifier keys — the same check
// react-router-dom's own Link uses internally to decide whether to take
// over navigation (vs letting the browser handle ctrl/cmd/middle-click as
// "open in new tab" normally).
function isPlainLeftClick(event) {
    return event.button === 0 && !event.metaKey && !event.altKey && !event.ctrlKey && !event.shiftKey
}

// react-router-dom's built-in <NavLink viewTransition> only works with the
// data router (createBrowserRouter/RouterProvider) — this app uses plain
// declarative <BrowserRouter>, where that prop is silently a no-op (verified
// against the installed and latest react-router source, and against React
// Router's own docs, which mark view transitions "Not available" in
// Declarative Mode). document.startViewTransition() is a native browser API
// though — nothing about calling it manually requires the data router.
// flushSync is required here: startViewTransition's callback needs the DOM
// update to happen synchronously so it can capture the "after" snapshot —
// a normal (batched, async) navigate() would race it.
function navigateWithTransition(navigate, to) {
    if (!document.startViewTransition) {
        navigate(to)
        return
    }
    document.startViewTransition(() => {
        flushSync(() => navigate(to))
    })
}

function Header() {
    const { user, logout } = useAuth()
    const navigate = useNavigate()
    const isCompact = useCompactView()
    const [mobileMenuOpen, setMobileMenuOpen] = useState(false)
    const headerRef = useRef(null)
    const menuButtonRef = useRef(null)

    useEffect(() => {
        if (!mobileMenuOpen) return

        const closeOnOutsideClick = (event) => {
            if (!headerRef.current?.contains(event.target)) setMobileMenuOpen(false)
        }
        const closeOnEscape = (event) => {
            if (event.key === 'Escape') {
                setMobileMenuOpen(false)
                menuButtonRef.current?.focus()
            }
        }

        document.addEventListener('pointerdown', closeOnOutsideClick)
        document.addEventListener('keydown', closeOnEscape)
        return () => {
            document.removeEventListener('pointerdown', closeOnOutsideClick)
            document.removeEventListener('keydown', closeOnEscape)
        }
    }, [mobileMenuOpen])

    const handleNavClick = (to, fromMobileMenu = false) => (event) => {
        if (!isPlainLeftClick(event)) return
        event.preventDefault()
        if (fromMobileMenu) setMobileMenuOpen(false)
        navigateWithTransition(navigate, to)
    }

    const handleMobileLogout = () => {
        setMobileMenuOpen(false)
        logout()
    }

    return (
        <header ref={headerRef} className={`header${user ? ' header--authenticated' : ''}`}>
            <div className="header-inner">
                <div className="brand">
                    <div className="brand-icon">
                        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                            <path d="M12 2L2 7l10 5 10-5-10-5z" />
                            <path d="M2 17l10 5 10-5" />
                            <path d="M2 12l10 5 10-5" />
                        </svg>
                    </div>
                    <span className="brand-name">KLASSIO</span>
                    <span className="brand-badge">Beta</span>
                    {user && (
                        <NavLink
                            to="/"
                            className="mobile-brand-home"
                            aria-label="KLASSIO home"
                            onClick={handleNavClick('/', true)}
                        />
                    )}
                </div>

                {user && (
                    <button
                        ref={menuButtonRef}
                        type="button"
                        className="mobile-menu-toggle"
                        aria-label={mobileMenuOpen ? 'Close menu' : 'Open menu'}
                        aria-expanded={mobileMenuOpen}
                        aria-controls="mobile-header-menu"
                        onClick={() => setMobileMenuOpen(open => !open)}
                    >
                        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" aria-hidden="true">
                            <path d="M4 6h16M4 12h16M4 18h16" />
                        </svg>
                    </button>
                )}

                {user && (
                    <nav className="header-nav">
                        {/* Scoped to the desktop links — the app's persistent nav
                            destinations. Every other navigation (Home into a marking
                            session, back buttons, etc.) is process flow, not nav, and
                            stays untransitioned. See the scale+fade rules in index.css. */}
                        <NavLink to="/" end className="header-nav-link" onClick={handleNavClick('/')}>Home</NavLink>
                        <NavLink to="/marking-sessions" className="header-nav-link" onClick={handleNavClick('/marking-sessions')}>Sessions</NavLink>
                        <NavLink to="/create-class" className="header-nav-link" onClick={handleNavClick('/create-class')}>Create Class</NavLink>
                    </nav>
                )}

                {user ? (
                    <div className="header-user">
                        <span className="header-user-name">{user.name}</span>
                        <button className="header-logout-btn" onClick={logout}>
                            Sign out
                        </button>
                    </div>
                ) : (
                    <div className="header-status">
                        <div className="status-dot" />
                        <span>AI online</span>
                    </div>
                )}
            </div>
            {user && (
                <nav
                    id="mobile-header-menu"
                    className="mobile-header-menu"
                    aria-label="Navigation menu"
                    data-open={mobileMenuOpen}
                    inert={!mobileMenuOpen}
                >
                    <div className="mobile-menu-items">
                        {/* A narrow laptop window uses this menu too, and can open
                            Create Class; phones and touch tablets can't
                            (utils/viewQueries.js). */}
                        {mobileMenuLinks(isCompact).map(link => (
                            <NavLink key={link.to} to={link.to} end={link.end} className="mobile-menu-link"
                                     onClick={handleNavClick(link.to, true)}>{link.label}</NavLink>
                        ))}
                        <button type="button" className="mobile-menu-link mobile-menu-signout" onClick={handleMobileLogout}>Sign out</button>
                    </div>
                </nav>
            )}
        </header>
    )
}

// AppContent lives inside AuthProvider so it can call useAuth()
// and own the inactivity warning state
function AppContent() {
    const { user, logout, refreshToken } = useAuth()
    const [showWarning, setShowWarning] = useState(false)

    const handleIdle = useCallback(() => {
        if (user) setShowWarning(true)
    }, [user])

    const { resetTimer } = useInactivityTimer({ onIdle: handleIdle, enabled: !!user })

    const handleStayLoggedIn = async () => {
        const ok = await refreshToken()
        if (ok) {
            setShowWarning(false)
            resetTimer()
        } else {
            // Token is genuinely invalid — force logout
            logout()
        }
    }

    const handleLogout = () => {
        setShowWarning(false)
        logout()
    }

    return (
        <>
            {showWarning && user && (
                <InactivityModal
                    onStayLoggedIn={handleStayLoggedIn}
                    onLogout={handleLogout}
                />
            )}
            <Header />
            {/* view-transition-name lives here, not on #root — this is what keeps
                Header (logo, nav links, username, sign out) static while only the
                routed page content scales/fades. See index.css. */}
            <div className="route-transition-target">
                <Routes>
                    <Route path="/login"  element={<PublicRoute><Login /></PublicRoute>} />
                    <Route path="/signup" element={<PublicRoute><Signup /></PublicRoute>} />
                    <Route path="/"             element={<ProtectedRoute><Home /></ProtectedRoute>} />
                    <Route path="/create-class"          element={<ProtectedRoute><DesktopOnlyRoute><CreateClass /></DesktopOnlyRoute></ProtectedRoute>} />
                    <Route path="/marking-sessions" element={<ProtectedRoute><PreviousSessions /></ProtectedRoute>} />
                    <Route path="/marking-sessions/:lessonId" element={<ProtectedRoute><DesktopOnlyRoute><StudentFeedback fromSessions /></DesktopOnlyRoute></ProtectedRoute>} />
                    <Route path="/marking-sessions/:lessonId/review" element={<ProtectedRoute><DesktopOnlyRoute><ReviewClass fromSessions /></DesktopOnlyRoute></ProtectedRoute>} />
                    <Route path="/marking-sessions/:lessonId/review/:studentId" element={<ProtectedRoute><DesktopOnlyRoute><ReviewEssay fromSessions /></DesktopOnlyRoute></ProtectedRoute>} />
                    <Route path="/student-marking/:lessonId" element={<ProtectedRoute><StudentMarking /></ProtectedRoute>} />
                    <Route path="/select-question/:lessonId" element={<ProtectedRoute><SelectQuestion /></ProtectedRoute>} />
                    <Route path="/student-feedback/:lessonId" element={<ProtectedRoute><DesktopOnlyRoute><StudentFeedback /></DesktopOnlyRoute></ProtectedRoute>} />
                    {/* Teacher review: the backend's TEACHER_REVIEW_ENABLED flag
                        gates it; the page says so when it's off. */}
                    <Route path="/review/:lessonId" element={<ProtectedRoute><DesktopOnlyRoute><ReviewClass /></DesktopOnlyRoute></ProtectedRoute>} />
                    <Route path="/review/:lessonId/:studentId" element={<ProtectedRoute><DesktopOnlyRoute><ReviewEssay /></DesktopOnlyRoute></ProtectedRoute>} />
                    <Route path="*"                      element={<Navigate to="/" replace />} />
                </Routes>
            </div>
        </>
    )
}

function App() {
    return (
        <BrowserRouter>
            <AuthProvider>
                <AppContent />
            </AuthProvider>
        </BrowserRouter>
    )
}

export default App
