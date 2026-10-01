FROM docker:28.0.1-cli
RUN apk add --no-cache bash coreutils util-linux
COPY bin /proof/bin
ENV PATH=/proof/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin
RUN mkdir -p /etc/factory /etc/systemd/system /usr/local/lib/factory /run/lock /proof/templates \
    && mv /usr/local/bin/docker /proof/docker-real \
    && cp /proof/bin/docker /proof/bin/aws /proof/templates/ \
    && printf 'ID="amzn"\nVERSION_ID="2023"\n' > /etc/os-release \
    && printf "FACTORY_VOLUME_SERIAL='vol0123456789abcdef0'\n" > /etc/factory/host.env \
    && printf 'FACTORY_EXECUTION_MODE=local\n' > /etc/factory/runtime.env \
    && touch /etc/factory/mounts.conf \
    && chmod 600 /etc/factory/*.env /etc/factory/mounts.conf \
    && chmod 755 /proof/bin/* /proof/templates/*
ENTRYPOINT ["sleep", "infinity"]
