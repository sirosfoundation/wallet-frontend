import { createContext } from 'react';
import type { AuthTokens } from '@/lib/auth';

export const AuthTokensContext = createContext<AuthTokens | null>(null);
