# Use official Node LTS image
FROM node:18-alpine AS base
WORKDIR /app

# Install dependencies (only package.json needed)
COPY package.json package-lock.json* ./
RUN npm ci --only=production

# Copy application code
COPY . .

# Expose the port the app runs on
EXPOSE 8787

# Run the server (binds to 0.0.0.0 by default)
CMD ["node","server.js"]
