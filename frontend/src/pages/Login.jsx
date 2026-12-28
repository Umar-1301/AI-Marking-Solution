import { useEffect, useState } from 'react'
import { Link, useSearchParams } from 'react-router-dom'
import { useAuth } from '../context/AuthContext'
import { getAuthMethods } from '../services/api'
import { entraSignInPath, signInMessage } from '../utils/signIn'

// Relative path — see services/api.js for why.
const API_BASE = '/api'

const EMAIL_REGEX = /^[a-zA-Z0-9_%+-]+(\.[a-zA-Z0-9_%+-]+)*@[a-zA-Z0-9-]+(\.[a-zA-Z0-9-]+)*\.[a-zA-Z]{2,}$/
const isValidEmail = (e) => e.length <= 254 && EMAIL_REGEX.test(e)

function ErrorNote({ children }) {
    return (
        <div className="auth-error" role="alert">
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                <circle cx="12" cy="12" r="10" />
                <line x1="12" y1="8" x2="12" y2="12" />
                <line x1="12" y1="16" x2="12.01" y2="16" />
            </svg>
            {children}
        </div>
    )
}

function Login() {
    const { login } = useAuth()
    const [searchParams, setSearchParams] = useSearchParams()
    // Which ways to sign in the backend has switched on; null while loading.
    const [methods, setMethods] = useState(null)
    const [email, setEmail] = useState('')
    const [password, setPassword] = useState('')
    const [error, setError] = useState(null)
    const [loading, setLoading] = useState(false)
    const [leaving, setLeaving] = useState(false)

    // Why a sign-in through Entra didn't complete: in the address, or, after
    // the backend also signed the teacher out at Entra, from the methods
    // request. Kept from the first render, so it stays after the address is
    // tidied below.
    const [addressReason] = useState(() => searchParams.get('signin'))
    const returnMessage = signInMessage(addressReason ?? methods?.signinResult)

    // Take ?signin=... off the address once read, so a refresh or a later
    // visit doesn't show an old message.
    useEffect(() => {
        if (searchParams.has('signin')) setSearchParams({}, { replace: true })
    }, [searchParams, setSearchParams])

    useEffect(() => {
        let cancelled = false
        getAuthMethods()
            .then(found => { if (!cancelled) setMethods(found) })
            .catch(() => {
                if (cancelled) return
                setMethods({ entra: false, password: false })
                setError('Unable to connect to the server')
            })
        return () => { cancelled = true }
    }, [])

    // Back from Entra's page with the browser's Back button, the page can be
    // restored as it was left; re-enable the button.
    useEffect(() => {
        const restored = (event) => { if (event.persisted) setLeaving(false) }
        window.addEventListener('pageshow', restored)
        return () => window.removeEventListener('pageshow', restored)
    }, [])

    const startEntraSignIn = () => {
        setLeaving(true)
        window.location.assign(entraSignInPath())
    }

    const handleSubmit = async (e) => {
        e.preventDefault()
        setError(null)

        if (!isValidEmail(email.trim())) {
            setError('Please enter a valid email address')
            return
        }

        setLoading(true)
        try {
            const res = await fetch(`${API_BASE}/auth/login`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ email, password }),
                credentials: 'include',
            })
            const data = await res.json()

            if (!res.ok) {
                setError(data.error || 'Login failed')
                return
            }

            login(data.user)
        } catch {
            setError('Unable to connect to the server')
        } finally {
            setLoading(false)
        }
    }

    return (
        <div className="auth-page">
            <div className="auth-card">
                <div className="auth-brand">
                    <div className="brand-icon">
                        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                            <path d="M12 2L2 7l10 5 10-5-10-5z" />
                            <path d="M2 17l10 5 10-5" />
                            <path d="M2 12l10 5 10-5" />
                        </svg>
                    </div>
                    <span className="auth-brand-name">KLASSIO</span>
                </div>

                <div className="auth-header">
                    <h1 className="auth-title">Welcome back</h1>
                    <p className="auth-subtitle">Sign in to your account to continue</p>
                </div>

                {returnMessage && <ErrorNote>{returnMessage}</ErrorNote>}

                {methods?.entra && (
                    <button className="auth-submit" type="button" onClick={startEntraSignIn} disabled={leaving}>
                        {leaving ? 'Opening sign-in…' : 'Sign in'}
                    </button>
                )}

                {methods?.entra && methods?.password && (
                    <div className="auth-divider"><span>or sign in with your password</span></div>
                )}

                {methods?.password && (
                    <form className="auth-form" onSubmit={handleSubmit} noValidate>
                        <div className="auth-field">
                            <label className="auth-label" htmlFor="email">Email address</label>
                            <input
                                id="email"
                                className="auth-input"
                                type="email"
                                placeholder="you@school.com"
                                value={email}
                                onChange={e => setEmail(e.target.value)}
                                required
                                autoComplete="email"
                            />
                        </div>

                        <div className="auth-field">
                            <label className="auth-label" htmlFor="password">Password</label>
                            <input
                                id="password"
                                className="auth-input"
                                type="password"
                                placeholder="••••••••"
                                value={password}
                                onChange={e => setPassword(e.target.value)}
                                required
                                autoComplete="current-password"
                            />
                        </div>

                        {error && <ErrorNote>{error}</ErrorNote>}

                        <button className="auth-submit" type="submit" disabled={loading}>
                            {loading ? 'Signing in…' : methods.entra ? 'Sign in with password' : 'Sign in'}
                        </button>
                    </form>
                )}

                {error && !methods?.password && <ErrorNote>{error}</ErrorNote>}

                <p className="auth-switch">
                    Don't have an account?{' '}
                    <Link to="/signup" className="auth-link">Create one</Link>
                </p>
            </div>
        </div>
    )
}

export default Login
