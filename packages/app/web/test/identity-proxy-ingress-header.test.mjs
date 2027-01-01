import { proxyIngressCases } from "./identity-proxy-ingress-cases.mjs";

// REQ16-PROXY = A over the real ingress, proxy in trusted-header mode. Run: node --test test/identity-proxy-ingress-header.test.mjs
proxyIngressCases("header");
