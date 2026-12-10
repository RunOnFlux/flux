# The Arcane link arithmetic and its frames come out of the node image: the stub
# authenticates with FluxOS's own linkCrypto.js, peerCodec.js and runtimeCertificate.js,
# so it cannot drift from the node it talks to. package.json carries the modules they load.
# That makes flux-e2e-fluxos-01 a build dependency of this stub - build-images.sh
# builds it first and passes its tag through.
ARG FLUX_E2E_TAG=latest
FROM flux-e2e-fluxos-01:${FLUX_E2E_TAG} AS nodeimage

FROM node:20-slim

# The harness clock (runner/framework/harness-clock.js): a suite that shares one
# preloads this library from a fixed path, whatever the architecture.
RUN apt-get update && apt-get install -y --no-install-recommends libfaketime \
    && rm -rf /var/lib/apt/lists/* \
    && ln -s "$(dpkg -L libfaketime | grep '/libfaketime.so.1$')" /usr/local/lib/libfaketime.so.1 \
    && test -e /usr/local/lib/libfaketime.so.1

WORKDIR /app

COPY package.json ./
RUN npm install --production

COPY index.js ./
COPY --from=nodeimage /flux/ZelBack/src/services/utils/linkCrypto.js ./linkCrypto.js
COPY --from=nodeimage /flux/ZelBack/src/services/utils/peerCodec.js ./peerCodec.js
COPY --from=nodeimage /flux/ZelBack/src/services/utils/runtimeCertificate.js ./runtimeCertificate.js

EXPOSE 16127 16128

CMD ["node", "index.js"]
