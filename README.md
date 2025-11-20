Hackathon-Idea-Generator Use cases

For geerating ideas : <br>
curl -X POST "https://hackathonidea.swayamshetkar.workers.dev/generate"   -H "Content-Type: application/json"   -d '{"custom_prompt":"blockchain and web3 ideas"}'

For getting in deatils of generated idea : <br>
curl -X POST "https://hackathonidea.swayamshetkar.workers.dev/details"   -H "Content-Type: application/json"   -d '{
    "idea_id": 2,
    "title": "NFT Marketplace for Digital Art"
  }'
