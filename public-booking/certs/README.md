# Supabase database trust anchor

`supabase-ca.crt` is the public Supabase Root 2021 CA certificate, downloaded
over HTTPS from Supabase's certificate distribution:
https://supabase-downloads.s3-ap-southeast-1.amazonaws.com/prod/ssl/prod-ca-2021.crt

SHA-256 of the downloaded file:
`700723581420dd1ac98fd7e9ac529f0ef210eadcaf87fc868a3ad7d114c2f3b7`

The production database connection was verified with this CA and hostname
verification. It is public trust material, not a private key. For the container,
use `sslmode=verify-full&sslrootcert=/etc/ssl/certs/supabase-ca.crt` in the database
URL. Follow Supabase's certificate rotation guidance; do not disable verification.
