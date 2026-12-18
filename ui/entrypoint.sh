#!/bin/sh
set -eu
envsubst '$FHIR_STUDIO_SERVER_PUBLIC_API_BASE_URL' \
  < /etc/fhir-studio/configuration.template.js \
  > /usr/share/nginx/html/configuration.js
exec nginx -g 'daemon off;'
