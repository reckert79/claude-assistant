#!/bin/bash
# Update Tidbyt Lunch Menu Display
# Runs daily to refresh the menu

cd /Users/mini/claude-assistant/tidbyt-lunch

# Render the star file to webp
/opt/homebrew/bin/pixlet render ashland_lunch.star

# Push to Tidbyt with installation ID so it stays in rotation
/opt/homebrew/bin/pixlet push comically-refreshed-revealing-albatross-420 ashland_lunch.webp \
  --api-token "eyJhbGciOiJFUzI1NiIsImtpZCI6IjY1YzFhMmUzNzJjZjljMTQ1MTQyNzk5ODZhMzYyNmQ1Y2QzNTI0N2IiLCJ0eXAiOiJKV1QifQ.eyJhdWQiOiJodHRwczovL2FwaS50aWRieXQuY29tIiwiZXhwIjozMzQ1NTc4NjM3LCJpYXQiOjE3Njg3Nzg2MzcsImlzcyI6Imh0dHBzOi8vYXBpLnRpZGJ5dC5jb20iLCJzdWIiOiJkMktxYVZLWUZ4T3VoMUJxMHQ2TWJqdkZNZHcxIiwic2NvcGUiOiJkZXZpY2UiLCJkZXZpY2UiOiJjb21pY2FsbHktcmVmcmVzaGVkLXJldmVhbGluZy1hbGJhdHJvc3MtNDIwIn0.blqvH2tEyL-xvCoikFKxENGK-2lChBnr9srwQcdRGLu1wZAqjQG40fMwsSmMGjsgaL0znYQcMhM5D01ap0p76Q" \
  --installation-id ashlandlunch

echo "$(date): Lunch menu updated" >> /Users/mini/claude-assistant/tidbyt-lunch/update.log
