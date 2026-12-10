const { cloudinary } = require("../config/cloudinary");
const fs = require("fs/promises");

const removeTempFile = async (localFilePath) => {
    if (!localFilePath) return;
    try {
        await fs.unlink(localFilePath);
    } catch (err) {
        if (err.code !== "ENOENT") {
            console.error("Failed to remove temporary file:", err.message);
        }
    }
};

const uploadOnCloudinary = async (
    localFilePath,
    resourceType = "raw"
) => {
    try {
        if (!localFilePath) {
            return null;
        }

        const response = await cloudinary.uploader.upload(
            localFilePath,
            {
                resource_type: resourceType,
                folder: "placementHub/resumeandprofile",
                access_mode: "public"
            }
        );

        await removeTempFile(localFilePath);

        return response;

    } catch (error) {
        console.error(
            "Cloudinary upload failed:",
            error.message
        );

        await removeTempFile(localFilePath);

        return null;
    }
};


const deleteFromCloudinary = async (
    publicId,
    resourceType = "raw"
) => {
    try {
        if (!publicId) {
            return {
                success: false,
                message: "Cloudinary public ID is required"
            };
        }

        const response = await cloudinary.uploader.destroy(
            publicId,
            {
                resource_type: resourceType
            }
        );

        if (
            response.result === "ok" ||
            response.result === "not found"
        ) {
            return {
                success: true,
                message:
                    response.result === "ok"
                        ? "PDF deleted successfully"
                        : "PDF was already deleted",
                result: response
            };
        }

        return {
            success: false,
            message: "Cloudinary did not delete the file",
            result: response
        };

    } catch (error) {
        console.error(
            "Cloudinary delete failed:",
            error
        );

        return {
            success: false,
            message: "Failed to delete PDF file from Cloudinary",
            error: error?.message || String(error)
        };
    }
};


module.exports = {
    uploadOnCloudinary,
    deleteFromCloudinary,
    deleteFromeCloudinary: deleteFromCloudinary,
};