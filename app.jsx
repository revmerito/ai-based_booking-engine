import { useQuery } from '@tanstack/react-query';

const HotelList = () => {

    const { data: hotels, isLoading, isError } = useQuery({
        queryKey: ['hotels'],
        queryFn: async () => {

            response = await fetch("api/staybooker/all-hotels");
            return response.json();
        }
    });

    if (isLoading) {
        return <h1>Bhai wait kar bhai </h1>
    }

    if (isError) {
        return <h2>error aa gayi ji </h2>

    }

    return (
        <div>
            <h1> All hotels</h1>
            {hotels.map(hotel) =>(
            <div> key={hotel._id} </div>
            <h2>{hotel.name}</h2>
            )}



        </div>
    )
}


