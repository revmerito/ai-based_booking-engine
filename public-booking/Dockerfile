FROM golang:1.27.5-alpine AS build
WORKDIR /src
COPY public-booking/go.mod public-booking/go.sum ./
RUN go mod download
COPY public-booking/ ./
RUN CGO_ENABLED=0 go build -trimpath -ldflags="-s -w" -o /server ./cmd/server

FROM gcr.io/distroless/static-debian12:nonroot
COPY --from=build /server /server
COPY public-booking/certs/supabase-ca.crt /etc/ssl/certs/supabase-ca.crt
ENV PORT=8090
EXPOSE 8090
USER nonroot:nonroot
ENTRYPOINT ["/server"]
