FROM nginx:stable-alpine

# Set envsubst filter to only replace explicit app variables (prevents stripping nginx variables like $host, $remote_addr)
ENV NGINX_ENVSUBST_FILTER="^(MEDIA_LOCAL_PUBLIC_PATH|PLAYNEST_DOMAIN|BLOG_DOMAIN|API_DOMAIN|INTERNAL_SSR_SECRET|CDN_IR_DOMAIN|CDN_GLOBAL_DOMAIN|CDN_CORS_ALLOWED_ORIGIN|CDN_ORIGIN_VERIFY_SECRET)$"

# Remove default configuration
RUN rm /etc/nginx/conf.d/default.conf

# Copy global configuration
COPY nginx.conf /etc/nginx/nginx.conf

# Copy shared security header snippets
COPY snippets/ /etc/nginx/snippets/

# Copy template configuration (will be processed by envsubst at startup)
COPY conf.d/app.conf.template /etc/nginx/templates/app.conf.template

# The official NGINX image includes a script that automatically runs envsubst on templates
# located in /etc/nginx/templates/*.template and outputs them to /etc/nginx/conf.d/*.conf
# as long as the NGINX_ENVSUBST_OUTPUT_DIR environment variable is not changed.

EXPOSE 80 443

CMD ["nginx", "-g", "daemon off;"]
