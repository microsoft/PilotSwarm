import { proxyIngressCases } from "./identity-proxy-ingress-cases.mjs";

// REQ16-PROXY = A over the real ingress, proxy in signed-assertion mode. Run: node --test test/identity-proxy-ingress-jwt.test.mjs
proxyIngressCases("jwt");
