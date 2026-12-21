# An OpenSSH server for the sftp tests: a user who may write everything it can reach, run commands and forward ports,
# so that only Periscope keeps the tests from changing anything. A second server on port 2222 offers old algorithms
# only.
FROM alpine:3.22
RUN apk add --no-cache openssh-server \
    && ssh-keygen -A \
    && adduser -D -s /bin/sh writer \
    && echo 'writer:secret' | chpasswd \
    && mkdir -p /srv/exchange /outside
COPY sshd_config /etc/ssh/sshd_config
COPY start.sh /start.sh
EXPOSE 22 2222
CMD ["/bin/sh", "/start.sh"]
