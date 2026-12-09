/** Public user shape returned by /api/auth/* (RNF-010: alias, never exposed secrets). */
export interface PublicUser {
  id: string;
  name: string;
  alias: string;
  email: string;
  isDemo: boolean;
}
