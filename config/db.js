const dns = require("node:dns");

// Optional DNS override for environments where Node SRV resolution fails
if (process.env.MONGO_DNS_SERVERS) {
    dns.setServers(
        process.env.MONGO_DNS_SERVERS.split(",").map((s) => s.trim()).filter(Boolean)
    );
}

const mongoose = require("mongoose");


const connectDB = async () => {
    try {
        if (!process.env.MONGO_URI) {
            throw new Error("MONGO_URI is missing. Check your .env file.");
        }

        await mongoose.connect(process.env.MONGO_URI);

        console.log("MongoDB connected successfully");

    

    } catch (error) {
        console.error("MongoDB connection failed:", error.message);
        throw error;
    }
};

module.exports = connectDB;