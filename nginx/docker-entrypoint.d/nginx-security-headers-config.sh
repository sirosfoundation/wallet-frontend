#!/usr/bin/env sh
set -e

# Available options from environment variables:
# - NGINX_SEC_HEADER_FILE (Default: "/etc/nginx/conf.d/security-headers.conf")
# - WS_URL
# - WALLET_ENGINE_URL
# - WALLET_BACKEND_URL
# - OHTTP_KEY_CONFIG
# - OHTTP_RELAY
# - VCT_REGISTRY_URL
# - OIDC_GATE_OP_URL
# - WMP_URL (the core_remote transport's endpoint, when not on WALLET_ENGINE_URL)
# - WMP_ENGINE (siros-wallet-core: core_remote reads the issuer metadata from the page)
# - ALLOWED_TRANSPORTS (with core_local, the page connects to issuers and verifiers itself)
# - NGINX_CSP_ENFORCE_RESOURCE_HTTPS ("true" or "false". Default: "false")
# - NGINX_ENABLE_HSTS ("true" or "false". Default: "false")

# -------------------------------------------------------------------------------------------------
if [ -z "${NGINX_SEC_HEADER_FILE}" ]; then
	NGINX_SEC_HEADER_FILE="/etc/nginx/conf.d/security-headers.conf"
fi

CONNECT_SRC="'self' data:"

# -------------------------------------------------------------------------------------------------
if [ -n "${WS_URL}" ]; then
	CONNECT_SRC="${CONNECT_SRC} ${WS_URL}"
	CONNECT_SRC="${CONNECT_SRC} $(echo "${WS_URL}" | sed 's|^wss://|https://|;s|^ws://|http://|')"
fi

if [ -n "${WALLET_ENGINE_URL}" ]; then
	CONNECT_SRC="${CONNECT_SRC} ${WALLET_ENGINE_URL}"
	CONNECT_SRC="${CONNECT_SRC} $(echo "${WALLET_ENGINE_URL}" | sed 's|^https://|wss://|;s|^http://|ws://|')"
fi

if [ -n "${WALLET_BACKEND_URL}" ]; then
	CONNECT_SRC="${CONNECT_SRC} ${WALLET_BACKEND_URL}"
fi

if [ -n "${OHTTP_KEY_CONFIG}" ]; then
	CONNECT_SRC="${CONNECT_SRC} ${OHTTP_KEY_CONFIG}"
fi

if [ -n "${OHTTP_RELAY}" ]; then
	CONNECT_SRC="${CONNECT_SRC} ${OHTTP_RELAY}"
fi

if [ -n "${VCT_REGISTRY_URL}" ]; then
	CONNECT_SRC="${CONNECT_SRC} ${VCT_REGISTRY_URL}"
fi

if [ -n "${OIDC_GATE_OP_URL}" ]; then
	CONNECT_SRC="${CONNECT_SRC} ${OIDC_GATE_OP_URL}"
fi

if [ -n "${FACETEC_API_URL}" ]; then
	CONNECT_SRC="${CONNECT_SRC} ${FACETEC_API_URL}"
fi

if [ -n "${WMP_URL}" ]; then
	CONNECT_SRC="${CONNECT_SRC} ${WMP_URL}"
fi

if [ "${NGINX_CSP_ENFORCE_RESOURCE_HTTPS}" = "true" ]; then
	RESOURCE_SCHEME_SRC="https:"
else
	RESOURCE_SCHEME_SRC="https: http:"
fi

# The wallet core in the browser (core_local) fetches issuers and verifiers
# straight from the page, and they can be any host, so it needs to connect to
# them like the images above. So does core_remote on siros-wallet-core's engine
# server (WMP_ENGINE=siros-wallet-core), for one read: the issuer metadata,
# which names an issued credential's format. Otherwise connect-src stays
# limited to the wallet's own services.
case ",$(echo "${ALLOWED_TRANSPORTS}" | tr -d ' ')," in
	*,core_local,*) CONNECT_SRC="${CONNECT_SRC} ${RESOURCE_SCHEME_SRC}" ;;
	*,core_remote,*)
		if [ "$(echo "${WMP_ENGINE}" | tr -d ' ')" = "siros-wallet-core" ]; then
			CONNECT_SRC="${CONNECT_SRC} ${RESOURCE_SCHEME_SRC}"
		fi
		;;
esac

# -------------------------------------------------------------------------------------------------
# Content Security Policy configuration
# TODO: We should restrict unsafe-inline, it's not a long-term solution:
#	      https://github.com/sirosfoundation/wallet-frontend/issues/251
CSP="default-src 'self'; \
script-src 'self' 'wasm-unsafe-eval'; \
style-src 'self'; \
font-src 'self' data:; \
img-src 'self' data: ${RESOURCE_SCHEME_SRC}; \
connect-src ${CONNECT_SRC}; \
frame-ancestors 'none'; \
base-uri 'self'; \
form-action 'self'"

# -------------------------------------------------------------------------------------------------
cat > "${NGINX_SEC_HEADER_FILE}" <<EOF
add_header Content-Security-Policy "${CSP}" always;
add_header X-Content-Type-Options "nosniff" always;
add_header X-Frame-Options "DENY" always;
add_header Referrer-Policy "strict-origin-when-cross-origin" always;
add_header X-Permitted-Cross-Domain-Policies "none" always;
add_header Permissions-Policy "microphone=(), geolocation=(), payment=()" always;
EOF

# -------------------------------------------------------------------------------------------------
if [ "${NGINX_ENABLE_HSTS}" = "true" ]; then
	echo 'add_header Strict-Transport-Security "max-age=63072000" always;' >> "${NGINX_SEC_HEADER_FILE}"
fi

# -------------------------------------------------------------------------------------------------
echo "Generated security headers: ${NGINX_SEC_HEADER_FILE}"
