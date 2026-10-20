import { useEffect } from "react";
import { useLocation, useNavigate } from "react-router-dom";
import { redirectLegacyHash } from "../lib/app-routing.js";

/**
 * Legacy deep links looked like /atmosphere/#campaign=X&session=Y&chunk=Z.
 * Express 302s /atmosphere -> /app/session, and per RFC 7231 the browser
 * keeps the original request's fragment across a redirect whose Location
 * has none, so the hash survives onto /app/session unchanged. This effect
 * runs once on first mount, converts that hash into the app's real deep-link
 * shape (query params: ?campaign=&session=&chunk=), and replaces the URL —
 * see the "Deep links" section of the task 1 completion comment for the
 * full contract that later tasks (esp. task 5, jumping from a graph node)
 * build on.
 */
export function useLegacyHashRedirect() {
  const location = useLocation();
  const navigate = useNavigate();
  useEffect(() => {
    const nextSearch = redirectLegacyHash(location.hash, location.search);
    if (!nextSearch) return;
    void navigate({ pathname: location.pathname, search: nextSearch }, { replace: true });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
}
