-- Sign-up now offers Wagon (between a sedan and an SUV).
ALTER TYPE "DriverVehicleType" ADD VALUE IF NOT EXISTS 'WAGON' AFTER 'SEDAN';
