import { createContext, useContext, useEffect, useRef, useState } from 'react'
import { useNavigate } from 'react-router-dom'
import { getSession, refreshSession } from '../services/api'
import { safeSignOutUrl } from '../utils/signIn'

// Relative path — see services/api.js for why.
const API_BASE = '/api'

const AuthContext = createContext(null)

export function AuthProvider({ children }) {
    const navigate = useNavigate()

    // Only the user object lives in state/localStorage — the token is an
    // httpOnly cookie managed entirely by the backend and never readable by JS.
    // Remove the legacy aimira_token key written by the pre-cookie version of
    // this app; leaving it causes stale-state confusion on first load.
    localStorage.removeItem('aimira_token')

    const [user, setUser] = useState(() => {
        try {
            return JSON.parse(localStorage.getItem('aimira_user') ?? 'null')
        } catch {
            return null
        }
    })

    // Bumped on every sign-in and sign-out, so a session check that started
    // before one of them doesn't overwrite it when it answers.
    const authChange = useRef(0)

    const login = (newUser) => {
        authChange.current += 1
        localStorage.setItem('aimira_user', JSON.stringify(newUser))
        setUser(newUser)
    }

    const forget = () => {
        authChange.current += 1
        localStorage.removeItem('aimira_user')
        setUser(null)
    }

    // On load, ask the backend who is signed in. This signs a teacher in on
    // the page when they come back from Entra (the cookie is set, but nothing
    // is stored here yet), and replaces a teacher remembered from an earlier
    // visit when the cookie now belongs to someone else, or to nobody.
    useEffect(() => {
        const started = authChange.current
        getSession()
            .then(sessionUser => {
                if (authChange.current !== started) return
                if (sessionUser) login(sessionUser)
                else forget()
            })
            .catch(() => {
                // Backend unreachable: keep what we have; requests will say so.
            })
    }, [])

    const logout = async () => {
        // The backend clears the httpOnly cookie. For an Entra session it also
        // returns Entra's sign-out address, so a shared computer is left
        // signed out there too, not only here.
        let signOutUrl = null
        try {
            const response = await fetch(`${API_BASE}/auth/logout`, {
                method: 'POST',
                credentials: 'include',
            })
            if (response.ok) signOutUrl = safeSignOutUrl((await response.json()).signOutUrl)
        } catch {
            // If the request fails the cookie will expire naturally via its maxAge
        }
        forget()
        if (signOutUrl) window.location.assign(signOutUrl)
        else navigate('/login')
    }

    // Called by the inactivity modal "Stay logged in" button.
    // The cookie is sent automatically; the backend issues a fresh cookie
    // and returns the updated user object.
    const refreshToken = async () => {
        const data = await refreshSession()
        if (!data) return false
        login(data.user)
        return true
    }

    return (
        <AuthContext.Provider value={{ user, login, logout, refreshToken }}>
            {children}
        </AuthContext.Provider>
    )
}

export const useAuth = () => useContext(AuthContext)
