#!/usr/bin/env bash
#
# Build all Docker images for FHIR Studio.
#
# Usage:
#   ./scripts/build-all.sh          # load a single-arch image into the local engine
#   ./scripts/build-all.sh --push   # push a multi-arch image
#
set -euo pipefail

push=false
if [[ "${1:-}" == "--push" ]]; then
  push=true
fi

if [[ "$push" == true ]]; then
  echo "Building and pushing FHIR Studio server..."
  docker buildx build --platform linux/arm64,linux/amd64 --push -f server/Dockerfile -t p3000/fhir-studio-server:latest .
  echo "Building and pushing FHIR Studio UI..."
  docker buildx build --platform linux/arm64,linux/amd64 --push -f ui/Dockerfile -t p3000/fhir-studio-ui:latest .
else
  echo "Building FHIR Studio server..."
  docker buildx build --load -f server/Dockerfile -t p3000/fhir-studio-server:latest .
  echo "Building FHIR Studio UI..."
  docker buildx build --load -f ui/Dockerfile -t p3000/fhir-studio-ui:latest .
fi
